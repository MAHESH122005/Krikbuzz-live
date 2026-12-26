require("dotenv").config();
const express = require("express");
const http = require("http");
const path = require("path");
const cors = require("cors");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const Database = require("better-sqlite3");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server, { path: "/ws", cors: { origin: "*" } });
app.use(cors());
app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));

const PORT = Number(process.env.PORT || 4000);
require("fs").mkdirSync(path.join(__dirname, "data"), { recursive: true });
const JWT_SECRET = process.env.JWT_SECRET || "development-only-change-me";
const MATCH_ID = process.env.DEMO_MATCH_ID || "demo";
function ensureDir() { require("fs").mkdirSync(path.dirname(process.env.DB_FILE || path.join(__dirname, "data", "krikbuzz.sqlite")), { recursive: true }); }
ensureDir();
const db = new Database(process.env.DB_FILE || path.join(__dirname, "data", "krikbuzz.sqlite"));
db.pragma("journal_mode = WAL");
db.exec(`
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'fan', created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS matches(id TEXT PRIMARY KEY, team_a TEXT NOT NULL, team_b TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'LIVE', innings INTEGER NOT NULL DEFAULT 1, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS balls(id INTEGER PRIMARY KEY AUTOINCREMENT, match_id TEXT NOT NULL, seq INTEGER NOT NULL, innings INTEGER NOT NULL, over_no INTEGER NOT NULL, ball_no INTEGER NOT NULL, batter TEXT, bowler TEXT, runs INTEGER NOT NULL, extras INTEGER NOT NULL DEFAULT 0, wicket INTEGER NOT NULL DEFAULT 0, legal INTEGER NOT NULL DEFAULT 1, commentary TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP, UNIQUE(match_id, seq));
CREATE TABLE IF NOT EXISTS predictions(id INTEGER PRIMARY KEY AUTOINCREMENT, match_id TEXT NOT NULL, user_id INTEGER NOT NULL, innings INTEGER NOT NULL, over_no INTEGER NOT NULL, bucket TEXT NOT NULL, actual_runs INTEGER, points INTEGER DEFAULT 0, UNIQUE(match_id,user_id,innings,over_no));
CREATE TABLE IF NOT EXISTS chat(id INTEGER PRIMARY KEY AUTOINCREMENT, match_id TEXT NOT NULL, user_id INTEGER NOT NULL, name TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
`);
const q = {
  userByEmail: db.prepare("SELECT * FROM users WHERE email=?"),
  createUser: db.prepare("INSERT INTO users(name,email,password_hash,role) VALUES(?,?,?,?)"),
  match: db.prepare("SELECT * FROM matches WHERE id=?"),
  ballsSince: db.prepare("SELECT * FROM balls WHERE match_id=? AND seq>? ORDER BY seq"),
  lastBall: db.prepare("SELECT * FROM balls WHERE match_id=? ORDER BY seq DESC LIMIT 1"),
  insertBall: db.prepare("INSERT INTO balls(match_id,seq,innings,over_no,ball_no,batter,bowler,runs,extras,wicket,legal,commentary) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)"),
  insertPrediction: db.prepare("INSERT INTO predictions(match_id,user_id,innings,over_no,bucket) VALUES(?,?,?,?,?)"),
  insertChat: db.prepare("INSERT INTO chat(match_id,user_id,name,text) VALUES(?,?,?,?)")
};
function sign(user) { return jwt.sign({ id:user.id, name:user.name, email:user.email, role:user.role }, JWT_SECRET, { expiresIn:"7d" }); }
function auth(req,res,next) {
  const token=(req.headers.authorization||"").replace(/^Bearer\s+/i,"");
  try { if(!token) throw new Error(); req.user=jwt.verify(token,JWT_SECRET); next(); }
  catch { res.status(401).json({error:"Authentication required"}); }
}
function admin(req,res,next) { if(req.user?.role!=="admin") return res.status(403).json({error:"Admin role required"}); next(); }
function getBalls(matchId) { return db.prepare("SELECT * FROM balls WHERE match_id=? ORDER BY seq").all(matchId); }
function scoreboard(matchId) {
  const balls=getBalls(matchId);
  const innings=balls.length ? balls[balls.length-1].innings : 1;
  const rows=balls.filter(b=>b.innings===innings);
  const runs=rows.reduce((s,b)=>s+b.runs+b.extras,0);
  const wickets=rows.reduce((s,b)=>s+b.wicket,0);
  const legal=rows.filter(b=>b.legal).length;
  return { matchId, innings, runs, wickets, legalBalls:legal, overs:`${Math.floor(legal/6)}.${legal%6}`, runRate:legal ? Number((runs/(legal/6)).toFixed(2)) : 0, lastSeq:balls.length?balls[balls.length-1].seq:0 };
}
function getCurrentOver(matchId) {
  const latest=q.lastBall.get(matchId);
  // A prediction is always for the next over. Once a delivery in an over exists,
  // that over is locked for predictions.
  return latest ? {innings:latest.innings, over:latest.over_no + 1} : {innings:1,over:0};
}
function settlePredictions(matchId, innings, overNo) {
  const rows=db.prepare("SELECT runs,extras FROM balls WHERE match_id=? AND innings=? AND over_no=?").all(matchId,innings,overNo);
  if(!rows.length) return;
  const total=rows.reduce((sum,b)=>sum+b.runs+b.extras,0);
  const actual=total<=5?"0-5":total<=10?"6-10":"11+";
  const buckets=["0-5","6-10","11+"];
  const update=db.prepare("UPDATE predictions SET actual_runs=?, points=? WHERE match_id=? AND innings=? AND over_no=? AND actual_runs IS NULL");
  const preds=db.prepare("SELECT id,bucket FROM predictions WHERE match_id=? AND innings=? AND over_no=? AND actual_runs IS NULL").all(matchId,innings,overNo);
  const tx=db.transaction(()=>preds.forEach(p=>update.run(total,p.bucket===actual?10:(Math.abs(buckets.indexOf(p.bucket)-buckets.indexOf(actual))===1?3:0),matchId,innings,overNo)));
  tx();
}
function aiCommentary(ball) {
  const outcome=ball.wicket ? "A wicket falls" : ball.runs===4 ? "FOUR" : ball.runs===6 ? "SIX" : `${ball.runs} run${ball.runs===1?"":"s"}`;
  return `${outcome}. ${ball.batter} faces ${ball.bowler}; this delivery adds ${ball.runs+ball.extras} to the total.`;
}
async function llm(prompt, fallback) {
  if(!process.env.LLM_API_URL || !process.env.LLM_API_KEY || !process.env.LLM_MODEL) return fallback;
  try {
    const r=await fetch(process.env.LLM_API_URL,{method:"POST",headers:{"Authorization":`Bearer ${process.env.LLM_API_KEY}`,"Content-Type":"application/json"},body:JSON.stringify({model:process.env.LLM_MODEL,messages:[{role:"system",content:"Use only supplied cricket data. If the answer is not in the data, say the data does not contain it. Never invent statistics."},{role:"user",content:prompt}],temperature:0.2})});
    if(!r.ok) return fallback;
    const data=await r.json(); return data.choices?.[0]?.message?.content || fallback;
  } catch { return fallback; }
}
function moderate(text) {
  const bad=/\b(idiot|stupid|hate you|kill yourself|abuseword)\b/i;
  return !bad.test(text);
}
function emitBall(matchId, ball) {
  io.to(`match:${matchId}`).emit("ball", {type:"ball", ...ball, scoreboard:scoreboard(matchId)});
}
function seed() {
  if(!q.match.get(MATCH_ID)) db.prepare("INSERT INTO matches(id,team_a,team_b,status) VALUES(?,?,?,'LIVE')").run(MATCH_ID,"India","Australia");
  const adminEmail=(process.env.ADMIN_EMAIL||"admin@krikbuzz.local").toLowerCase();
  if(!q.userByEmail.get(adminEmail)) q.createUser.run("Krikbuzz Admin",adminEmail,bcrypt.hashSync(process.env.ADMIN_PASSWORD||"Admin@12345",10),"admin");
  const fanEmail="fan@krikbuzz.local";
  if(!q.userByEmail.get(fanEmail)) q.createUser.run("Demo Fan",fanEmail,bcrypt.hashSync("Fan@12345",10),"fan");
}
seed();

app.get("/api/health",(req,res)=>res.json({status:"ok"}));
app.post("/api/auth/signup",async(req,res)=>{
  const {email,password,name}=req.body||{};
  if(!email||!password||!name||String(password).length<8) return res.status(400).json({error:"name, valid email and password (8+ characters) are required"});
  try {
    const info=q.createUser.run(String(name).trim(),String(email).toLowerCase().trim(),await bcrypt.hash(String(password),10),"fan");
    const user={id:info.lastInsertRowid,name:String(name).trim(),email:String(email).toLowerCase().trim(),role:"fan"};
    res.status(201).json({token:sign(user),user});
  } catch { res.status(409).json({error:"Email already registered"}); }
});
app.post("/api/auth/login",async(req,res)=>{
  const {email,password}=req.body||{}; const user=q.userByEmail.get(String(email||"").toLowerCase().trim());
  if(!user || !await bcrypt.compare(String(password||""),user.password_hash)) return res.status(401).json({error:"Invalid email or password"});
  res.json({token:sign(user),user:{id:user.id,name:user.name,email:user.email,role:user.role}});
});
app.get("/api/matches",(req,res)=>res.json({matches:db.prepare("SELECT * FROM matches ORDER BY created_at DESC").all().map(m=>({...m,scoreboard:scoreboard(m.id)}))}));
app.get("/api/matches/:id/balls",(req,res)=>{
  const since=Math.max(0,Number(req.query.since||0)); const match=q.match.get(req.params.id);
  if(!match) return res.status(404).json({error:"Match not found"});
  res.json({balls:q.ballsSince.all(req.params.id,since),scoreboard:scoreboard(req.params.id)});
});
app.get("/api/matches/:id/leaderboard",(req,res)=>{
  const rows=db.prepare(`SELECT u.name, p.user_id, SUM(p.points) points, COUNT(*) predictions FROM predictions p JOIN users u ON u.id=p.user_id WHERE p.match_id=? GROUP BY p.user_id ORDER BY points DESC, predictions DESC LIMIT 50`).all(req.params.id);
  res.json({leaderboard:rows});
});
app.post("/api/matches/:id/predictions",auth,(req,res)=>{
  const {innings,over,bucket}=req.body||{};
  if(!Number.isInteger(innings)||!Number.isInteger(over)||!["0-5","6-10","11+"].includes(bucket)) return res.status(400).json({error:"innings, over and bucket (0-5, 6-10, 11+) are required"});
  const current=getCurrentOver(req.params.id);
  if(current.innings!==innings || current.over!==over) return res.status(409).json({error:"Predictions are locked once the over starts"});
  try { q.insertPrediction.run(req.params.id,req.user.id,innings,over,bucket); res.status(201).json({message:"Prediction saved"}); }
  catch { res.status(409).json({error:"One prediction per fan per over"}); }
});
app.post("/api/matches/:id/chat",auth,(req,res)=>{
  const text=String(req.body?.text||"").trim();
  if(!text || text.length>300) return res.status(400).json({error:"Message must be 1–300 characters"});
  const recent=db.prepare("SELECT COUNT(*) n FROM chat WHERE user_id=? AND created_at >= datetime('now','-10 seconds')").get(req.user.id).n;
  if(recent>=5) return res.status(429).json({error:"Rate limit: maximum 5 messages per 10 seconds"});
  if(!moderate(text)) return res.status(422).json({error:"Message blocked by AI moderation"});
  const info=q.insertChat.run(req.params.id,req.user.id,req.user.name,text);
  const message={id:info.lastInsertRowid,name:req.user.name,text,createdAt:new Date().toISOString()};
  io.to(`match:${req.params.id}`).emit("chat",message); res.status(201).json({message});
});
app.post("/api/matches/:id/ask",auth,async(req,res)=>{
  const question=String(req.body?.question||"").trim(); if(!question) return res.status(400).json({error:"question is required"});
  const balls=getBalls(req.params.id); const score=scoreboard(req.params.id);
  const top=db.prepare(`SELECT u.name,p.points FROM predictions p JOIN users u ON u.id=p.user_id WHERE p.match_id=? ORDER BY p.points DESC LIMIT 1`).get(req.params.id);
  const topScorer=db.prepare("SELECT batter, SUM(runs) runs FROM balls WHERE match_id=? GROUP BY batter ORDER BY runs DESC LIMIT 1").get(req.params.id);
  const facts={scoreboard:score,topScorer:topScorer||null,latestBalls:balls.slice(-12).map(b=>({seq:b.seq,over:`${b.over_no}.${b.ball_no}`,runs:b.runs,extras:b.extras,wicket:b.wicket,commentary:b.commentary})),topPredictor:top||null};
  const fallback=`Current score: ${score.runs}/${score.wickets} in ${score.overs} overs (run rate ${score.runRate}). ${topScorer?`Top scorer in stored ball data: ${topScorer.batter} (${topScorer.runs} runs).`:"No batter score data yet."} ${top?`Top predictor: ${top.name} with ${top.points} points.`:"No prediction leaderboard points yet."} I can answer only from the stored match data shown here.`;
  const answer=await llm(`Question: ${question}\nStored match data JSON: ${JSON.stringify(facts)}`,fallback);
  res.json({answer,groundedIn:facts});
});
app.post("/api/matches/:id/simulate",auth,admin,(req,res)=>{
  const ball=generateBall(req.params.id); emitBall(req.params.id,ball); res.status(201).json({ball,scoreboard:scoreboard(req.params.id)});
});
function settlePredictions(matchId, innings, overNo) {
  const overBalls=db.prepare("SELECT runs,extras FROM balls WHERE match_id=? AND innings=? AND over_no=? AND legal=1").all(matchId,innings,overNo);
  const total=overBalls.reduce((sum,b)=>sum+b.runs+b.extras,0);
  const actual=total<=5?"0-5":total<=10?"6-10":"11+";
  const rank={"0-5":0,"6-10":1,"11+":2};
  const predictions=db.prepare("SELECT id,bucket FROM predictions WHERE match_id=? AND innings=? AND over_no=? AND actual_runs IS NULL").all(matchId,innings,overNo);
  const update=db.prepare("UPDATE predictions SET actual_runs=?,points=? WHERE id=?");
  const tx=db.transaction(()=>predictions.forEach(p=>{
    const distance=Math.abs(rank[p.bucket]-rank[actual]);
    update.run(total,distance===0?10:distance===1?3:0,p.id);
  }));
  tx();
}

function generateBall(matchId) {
  const latest=q.lastBall.get(matchId); const seq=(latest?.seq||0)+1;
  let innings=latest?.innings||1, over=latest?.over_no||0, ballNo=latest?.ball_no||0;
  if(latest && latest.legal && ballNo>=6) { settlePredictions(matchId, latest.innings, latest.over_no); over+=1; ballNo=0; }
  const runs=[0,1,1,2,3,4,0,6,1,0][Math.floor(Math.random()*10)];
  const wicket=Math.random()<0.035?1:0; const illegal=Math.random()<0.04;
  const legal=illegal?0:1; if(legal) ballNo+=1;
  const data={match_id:matchId,seq,innings,over_no:over,ball_no:ballNo,batter:seq%2?"A. Sharma":"V. Kohli",bowler:"P. Cummins",runs,wicket,extras:illegal?1:0,legal};
  data.commentary=aiCommentary(data);
  q.insertBall.run(matchId,seq,innings,over,ballNo,data.batter,data.bowler,runs,data.extras,wicket,legal,data.commentary);
  if(legal && ballNo===6) settlePredictions(matchId,innings,over);
  const stored={...data,matchId}; return stored;
}
let simulator;
function startSimulator() {
  if(simulator) clearInterval(simulator);
  simulator=setInterval(()=>{try { const ball=generateBall(MATCH_ID); emitBall(MATCH_ID,ball); } catch(e) { console.error("Simulator:",e.message); }},Math.max(1000,Number(process.env.BALL_INTERVAL_MS||3000)));
}
io.on("connection",(socket)=>{
  const {matchId=MATCH_ID,since=0}=socket.handshake.query||{};
  if(!q.match.get(String(matchId))) return socket.disconnect(true);
  socket.join(`match:${matchId}`);
  const missed=q.ballsSince.all(String(matchId),Math.max(0,Number(since)||0));
  missed.forEach(ball=>socket.emit("ball",{type:"ball",...ball,matchId,scoreboard:scoreboard(String(matchId)),replay:true}));
  socket.emit("connected",{matchId,lastSeq:scoreboard(String(matchId)).lastSeq,replayed:missed.length});
});
server.listen(PORT,()=>{console.log(`Krikbuzz Live running at http://localhost:${PORT}`); startSimulator();});
module.exports={app,server,db,scoreboard,generateBall};
