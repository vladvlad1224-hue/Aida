const express = require("express");
const Database = require("better-sqlite3");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const app = express();
app.use(express.json({limit:"1mb"}));
app.use(express.static(path.join(__dirname, "public")));
const db = new Database(process.env.DB_PATH || "app.db");
db.pragma("journal_mode = WAL");
db.exec(`
CREATE TABLE IF NOT EXISTS tests (
 id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, owner_name TEXT NOT NULL,
 answers TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS attempts (
 id INTEGER PRIMARY KEY AUTOINCREMENT, test_id TEXT NOT NULL,
 user_id TEXT NOT NULL, user_name TEXT NOT NULL, score INTEGER NOT NULL,
 answers TEXT NOT NULL, created_at TEXT NOT NULL
);
`);
const questions = JSON.parse(fs.readFileSync(path.join(__dirname,"questions.json"),"utf8"));
const ADMIN_ID = String(process.env.ADMIN_TELEGRAM_ID || "");
const BOT_TOKEN = process.env.BOT_TOKEN || "";
const WEB_APP_URL = process.env.WEB_APP_URL || "";

function verifyTelegram(initData) {
  if (!BOT_TOKEN || !initData) return null;
  const p = new URLSearchParams(initData);
  const hash = p.get("hash"); p.delete("hash");
  const check = [...p.entries()].sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>`${k}=${v}`).join("\n");
  const secret = crypto.createHmac("sha256","WebAppData").update(BOT_TOKEN).digest();
  const expected = crypto.createHmac("sha256",secret).update(check).digest("hex");
  if (!hash || !crypto.timingSafeEqual(Buffer.from(hash),Buffer.from(expected))) return null;
  const authDate = Number(p.get("auth_date") || 0);
  if (!authDate || Date.now()/1000-authDate > 86400) return null;
  try { return JSON.parse(p.get("user") || "{}"); } catch { return null; }
}
function userFrom(req) {
  const u = verifyTelegram(req.get("x-telegram-init-data") || req.body?.initData);
  if (u) return {id:String(u.id), name:[u.first_name,u.last_name].filter(Boolean).join(" ") || u.username || "Участник"};
  if (process.env.DEMO_MODE === "true") return {id:"demo-user",name:"Демо-пользователь"};
  return null;
}
app.get("/api/questions",(req,res)=>res.json(questions.map(({id,q,a})=>({id,q,a}))));
app.post("/api/tests",(req,res)=>{
  const u=userFrom(req); if(!u) return res.status(401).json({error:"Открой приложение через Telegram."});
  const {ownerName,answers}=req.body || {};
  if(typeof ownerName!=="string" || !ownerName.trim() || !Array.isArray(answers) || answers.length!==questions.length)
    return res.status(400).json({error:"Заполни имя и все 15 ответов."});
  for(let i=0;i<questions.length;i++) if(!Number.isInteger(answers[i]) || answers[i]<0 || answers[i]>=questions[i].a.length)
    return res.status(400).json({error:"Некорректный ответ."});
  const id=crypto.randomBytes(6).toString("hex");
  db.prepare("INSERT INTO tests VALUES(?,?,?,?,?)").run(id,u.id,ownerName.trim(),JSON.stringify(answers),new Date().toISOString());
  res.json({id,shareUrl:`https://t.me/aida_game_bot?startapp=test_${id}`});
});
app.get("/api/tests/:id",(req,res)=>{
 const t=db.prepare("SELECT id,owner_name FROM tests WHERE id=?").get(req.params.id);
 if(!t) return res.status(404).json({error:"Тест не найден."});
 res.json({id:t.id,ownerName:t.owner_name,questions:questions.map(({id,q,a})=>({id,q:q.replaceAll("{name}",t.owner_name),a}))});
});
app.post("/api/tests/:id/submit",(req,res)=>{
 const u=userFrom(req); if(!u) return res.status(401).json({error:"Открой приложение через Telegram."});
 const t=db.prepare("SELECT * FROM tests WHERE id=?").get(req.params.id);
 if(!t) return res.status(404).json({error:"Тест не найден."});
 const {answers}=req.body || {};
 if(!Array.isArray(answers) || answers.length!==questions.length) return res.status(400).json({error:"Ответь на все вопросы."});
 const key=JSON.parse(t.answers); let score=0;
 for(let i=0;i<questions.length;i++){ if(!Number.isInteger(answers[i]) || answers[i]<0 || answers[i]>=questions[i].a.length) return res.status(400).json({error:"Некорректный ответ."}); if(answers[i]===key[i]) score++; }
 db.prepare("INSERT INTO attempts(test_id,user_id,user_name,score,answers,created_at) VALUES(?,?,?,?,?,?)")
   .run(t.id,u.id,u.name,score,JSON.stringify(answers),new Date().toISOString());
 const rank=db.prepare("SELECT COUNT(*)+1 AS rank FROM attempts WHERE test_id=? AND score>?").get(t.id,score).rank;
 res.json({score,total:questions.length,rank});
});
app.get("/api/tests/:id/ranking",(req,res)=>{
 const u=userFrom(req); if(!u) return res.status(401).json({error:"Открой приложение через Telegram."});
 const t=db.prepare("SELECT * FROM tests WHERE id=?").get(req.params.id);
 if(!t) return res.status(404).json({error:"Тест не найден."});
 const rows=db.prepare("SELECT user_name,score,created_at FROM attempts WHERE test_id=? ORDER BY score DESC,created_at ASC LIMIT 50").all(t.id);
 res.json({owner:t.owner_name,ranking:rows});
});
app.get("/api/admin/questions",(req,res)=>{
 const u=userFrom(req); if(!u || !ADMIN_ID || u.id!==ADMIN_ID) return res.status(403).json({error:"Доступ только администратору."});
 res.json(questions);
});
app.get("/health",(req,res)=>res.json({ok:true}));
if(BOT_TOKEN && WEB_APP_URL) {
  fetch(`https://api.telegram.org/bot${BOT_TOKEN}/setChatMenuButton`,{
    method:"POST",headers:{"content-type":"application/json"},
    body:JSON.stringify({menu_button:{type:"web_app",text:"Открыть тест",web_app:{url:WEB_APP_URL}}})
  }).then(r=>r.json()).then(x=>console.log("Telegram menu button:",x.ok?"configured":"not configured")).catch(console.error);
}
const port=process.env.PORT || 3000;
app.listen(port,()=>console.log(`Server listening on ${port}`));
