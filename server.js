import express from "express";
import cors from "cors";
import dotenv from "dotenv";

dotenv.config();

const app = express();
app.use(cors());
app.use(express.json({ limit: "50mb" }));
app.use(express.static("public")); // Отдаёт файлы из папки public

// Тестовое хранилище (вместо KV)
const users = {}; // username -> { password, status }
const sessions = {}; // token -> username
const chats = {}; // username -> { chatId: { history, title, mode } }

// --- API ---
app.post("/api/login", (req, res) => {
  const { username, password } = req.body;
  if (!users[username] || users[username].password !== password) {
    return res.status(401).json({ error: "Неверный логин или пароль" });
  }
  const token = Math.random().toString(36).substring(2);
  sessions[token] = username;
  res.json({ token });
});

app.post("/api/register", (req, res) => {
  const { username, password } = req.body;
  if (users[username]) return res.status(400).json({ error: "Логин занят" });
  users[username] = {
    password,
    status: username === "admin" ? "approved" : "pending",
  };
  res.json({ status: users[username].status });
});

app.get("/api/me", (req, res) => {
  const token = req.headers.authorization?.replace("Bearer ", "");
  const username = sessions[token];
  if (!username) return res.status(401).json({ error: "Нет доступа" });
  res.json({
    username,
    status: users[username].status,
    isAdmin: username === "admin",
    isMainAdmin: username === "admin",
  });
});

app.get("/api/chats", (req, res) => {
  const token = req.headers.authorization?.replace("Bearer ", "");
  const username = sessions[token];
  if (!username) return res.status(401).json({ error: "Нет доступа" });
  const userChats = chats[username] || {};
  res.json({
    chats: Object.keys(userChats).map((id) => ({
      id,
      title: userChats[id].title,
      mode: userChats[id].mode,
    })),
  });
});

app.post("/api/chats", (req, res) => {
  const token = req.headers.authorization?.replace("Bearer ", "");
  const username = sessions[token];
  if (!username) return res.status(401).json({ error: "Нет доступа" });
  const id = Date.now().toString();
  if (!chats[username]) chats[username] = {};
  chats[username][id] = {
    history: [],
    title: "Новый чат",
    mode: req.body.mode || "coder",
  };
  res.json({
    chat: { id, title: "Новый чат", mode: req.body.mode || "coder" },
  });
});

app.get("/api/chats/:id", (req, res) => {
  const token = req.headers.authorization?.replace("Bearer ", "");
  const username = sessions[token];
  if (!username) return res.status(401).json({ error: "Нет доступа" });
  const chat = chats[username]?.[req.params.id];
  if (!chat) return res.status(404).json({ error: "Не найдено" });
  res.json({ chat: { id: req.params.id, ...chat } });
});

app.post("/api/chats/:id/message", async (req, res) => {
  const token = req.headers.authorization?.replace("Bearer ", "");
  const username = sessions[token];
  if (!username) return res.status(401).json({ error: "Нет доступа" });
  const chat = chats[username]?.[req.params.id];
  if (!chat) return res.status(404).json({ error: "Не найдено" });

  const { text, imageBase64 } = req.body;

  // Запрос к OpenRouter (или напрямую к API)
  try {
    const r = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.OPENROUTER_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "qwen/qwen-2.5-coder-32b-instruct",
        messages: [
          { role: "system", content: "Ты — эксперт по программированию." },
          ...chat.history,
          { role: "user", content: text },
        ],
        temperature: 0.8,
      }),
    });
    const data = await r.json();
    const reply = data.choices?.[0]?.message?.content || "Ошибка ИИ";
    chat.history.push({ role: "user", content: text });
    chat.history.push({ role: "assistant", content: reply });
    res.json({ reply, title: chat.title });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/admin/stats", (req, res) => {
  const token = req.headers.authorization?.replace("Bearer ", "");
  const username = sessions[token];
  if (username !== "admin")
    return res.status(403).json({ error: "Нет доступа" });
  const total = Object.keys(users).length;
  const approved = Object.values(users).filter(
    (u) => u.status === "approved",
  ).length;
  const pending = Object.values(users).filter(
    (u) => u.status === "pending",
  ).length;
  const blocked = Object.values(users).filter(
    (u) => u.status === "blocked",
  ).length;
  res.json({ total, approved, pending, blocked });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
