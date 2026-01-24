// server/check_models.js
import "dotenv/config";
import { GoogleGenerativeAI } from "@google/generative-ai";

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

async function listModels() {
  try {
    const models = await genAI.getGenerativeModel({ model: "gemini-1.5-flash" }).apiKey; // 验证 Key
    console.log("正在连接 Google 查询可用模型...");
    // 这是一个特殊的 trick，或者我们直接盲测
    // 官方 SDK 没有直接暴露 listModels 给普通用户，但我们可以试错
    
    const candidates = ["gemini-1.5-flash", "gemini-1.5-pro", "gemini-pro", "gemini-1.0-pro"];
    
    for (const m of candidates) {
        try {
            const model = genAI.getGenerativeModel({ model: m });
            await model.generateContent("Test");
            console.log(`✅ 模型可用: ${m}`);
        } catch (e) {
            console.log(`❌ 模型不可用: ${m} (${e.message.split(' ')[0]}...)`);
        }
    }
  } catch (e) {
    console.error(e);
  }
}
listModels();
