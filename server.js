import express from "express";
import Database from "better-sqlite3";
import dotenv from "dotenv";
import crypto from "node:crypto";
import fs from "node:fs";

dotenv.config();
const app = express();
app.use(express.json({limit:"100kb"}));
app.use(express.static("public"));
const db = new Database("app.sqlite");
db.pragma("journal_mode = WAL");
db.exec(`
CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tests (
 id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, owner_name TEXT NOT NULL,
 title TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS answer_keys (
 test_id TEXT NOT NULL, question_id INTEGER NOT NULL, answer_index INTEGER NOT NULL,
 PRIMARY KEY(test_id, question_id)
);
CREATE TABLE IF NOT EXISTS submissions (
 id TEXT PRIMARY KEY, test_id TEXT NOT NULL, participant_id TEXT NOT NULL,
 participant_name TEXT NOT NULL, answers TEXT NOT NULL, score INTEGER NOT NULL,
 created_at TEXT NOT NULL
);
`);
const questions = JSON.parse(fs.readFileSync("./questions.json","utf8"));
const demo = process.env.DEMO_MODE !== "false";

function verifyTelegramInitData(initData) {
  if (!process.env.BOT_TOKEN) throw new Error("BOT_TOKEN is not configured");
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");
  const dataCheckString = [...params.entries()].sort(([a],[b])=>a.localeCompare(b))
    .map(([k,v])=>`${k}=${v}`).join("\n");
  const secret = crypto.createHmac("sha256","WebAppData").update(process.env.BOT_TOKEN).digest();
  const calculated = crypto.createHmac("sha256",secret).update(dataCheckString).digest("hex");
  if (!crypto.timingSafeEqual(Buffer.from(calculated,"hex"),Buffer.from(hash,"hex"))) return null;
  const authDate = Number(params.get("auth_date") || 0);
  if (!authDate || Date.now()/1000-authDate > 86400) return null;
  try { return JSON.parse(params.get("user") || "null"); } catch { return null; }
}

function identity(req) {
  const initData = req.get("x-telegram-init-data") || "";
  const tgUser = initData ? verifyTelegramInitData(initData) : null;
  if (tgUser) return {id:String(tgUser.id), name:[tgUser.first_name,tgUser.last_name].filter(Boolean).join(" ") || tgUser.username || "Участник"};
  if (!demo) throw new Error("Откройте приложение через Telegram");
  return {id:"demo-user", name:"Демо-пользователь"};
}
function id() { return crypto.randomBytes(9).toString("base64url"); }
function safeIdentity(req,res,next) {
  try { req.identity = identity(req); next(); }
  catch(e) { res.status(401).json({error:e.message}); }
}
app.get("/api/me", safeIdentity, (req,res)=>res.json({user:req.identity, demo}));
app.get("/api/questions", (req,res)=>res.json(questions.map(q=>({id:q.id,question:q.question,options:q.options}))));

app.post("/api/tests", safeIdentity, (req,res)=>{
  const {name,title,answers} = req.body || {};
  if (!name?.trim() || !title?.trim()) return res.status(400).json({error:"Укажите имя и название теста"});
  if (!Array.isArray(answers) || answers.length !== questions.length) return res.status(400).json({error:"Нужно настроить ответы на все 15 вопросов"});
  for (const q of questions) {
    const a = answers.find(x=>x.questionId===q.id);
    if (!a || !Number.isInteger(a.answerIndex) || a.answerIndex<0 || a.answerIndex>=q.options.length)
      return res.status(400).json({error:`Не выбран ответ на вопрос ${q.id}`});
  }
  const testId=id(), ownerName=name.trim().slice(0,40);
  db.prepare("INSERT INTO tests VALUES (?,?,?,?,?)").run(testId,req.identity.id,ownerName,title.trim().slice(0,100),new Date().toISOString());
  const insert=db.prepare("INSERT INTO answer_keys VALUES (?,?,?)");
  const tx=db.transaction(()=>answers.forEach(a=>insert.run(testId,a.questionId,a.answerIndex)));
  tx();
  res.json({testId,sharePath:`/?test=${testId}`});
});
app.get("/api/tests/:testId", safeIdentity, (req,res)=>{
  const t=db.prepare("SELECT id,owner_id,owner_name,title FROM tests WHERE id=?").get(req.params.testId);
  if (!t) return res.status(404).json({error:"Тест не найден"});
  res.json({test:t, questions:questions.map(q=>({id:q.id,question:q.question.replaceAll("{name}",t.owner_name),options:q.options}))});
});
app.post("/api/tests/:testId/submit", safeIdentity, (req,res)=>{
  const test=db.prepare("SELECT id FROM tests WHERE id=?").get(req.params.testId);
  if (!test) return res.status(404).json({error:"Тест не найден"});
  const answers=req.body?.answers;
  if (!Array.isArray(answers) || answers.length!==questions.length) return res.status(400).json({error:"Ответьте на все вопросы"});
  let score=0;
  for (const q of questions) {
    const a=answers.find(x=>x.questionId===q.id);
    if (!a || !Number.isInteger(a.answerIndex) || a.answerIndex<0 || a.answerIndex>=q.options.length)
      return res.status(400).json({error:`Ответ на вопрос ${q.id} некорректен`});
    const key=db.prepare("SELECT answer_index FROM answer_keys WHERE test_id=? AND question_id=?").get(test.id,q.id);
    if (key && key.answer_index===a.answerIndex) score++;
  }
  const submissionId=id();
  db.prepare("INSERT INTO submissions VALUES (?,?,?,?,?,?,?)").run(submissionId,test.id,req.identity.id,req.identity.name,JSON.stringify(answers),score,new Date().toISOString());
  const rank=db.prepare("SELECT COUNT(*)+1 AS rank FROM submissions WHERE test_id=? AND score>?").get(test.id,score).rank;
  res.json({score,total:questions.length,rank,submissionId});
});
app.get("/api/tests/:testId/ranking", safeIdentity, (req,res)=>{
  const test=db.prepare("SELECT owner_id FROM tests WHERE id=?").get(req.params.testId);
  if (!test) return res.status(404).json({error:"Тест не найден"});
  const rows=db.prepare(`SELECT participant_name AS name,score,created_at AS createdAt
    FROM submissions WHERE test_id=? ORDER BY score DESC,created_at ASC`).all(req.params.testId);
  res.json({ranking:rows, isOwner:test.owner_id===req.identity.id});
});
app.get("/api/tests/:testId/submissions", safeIdentity, (req,res)=>{
  const test=db.prepare("SELECT owner_id FROM tests WHERE id=?").get(req.params.testId);
  if (!test) return res.status(404).json({error:"Тест не найден"});
  if (test.owner_id!==req.identity.id) return res.status(403).json({error:"Только владелец теста может смотреть подробные ответы"});
  const rows=db.prepare("SELECT participant_name AS name,answers,score,created_at AS createdAt FROM submissions WHERE test_id=? ORDER BY created_at DESC").all(req.params.testId);
  res.json({submissions:rows.map(r=>({...r,answers:JSON.parse(r.answers)}))});
});
app.get("*",(req,res)=>res.sendFile(process.cwd()+"/public/index.html"));
const port=Number(process.env.PORT||3000);
app.listen(port,()=>console.log(`Mini App server listening on ${port}`));
