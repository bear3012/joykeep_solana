import 'dotenv/config';
import { fileURLToPath } from 'url';
import { dirname, resolve } from 'path';
import dotenv from 'dotenv';

const __dirname = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: resolve(__dirname, '../.env') });

export async function askJoy(prompt) {
  const apiKey = process.env.JOY_BRAIN_KEY;
  let baseUrl = process.env.JOY_BRAIN_BASE_URL;
  const model = process.env.JOY_BRAIN_MODEL || "google/gemini-2.0-flash";

  if (!baseUrl) throw new Error("Missing JOY_BRAIN_BASE_URL");

  // 统一路径格式：去掉末尾斜杠，确保以 /v1 结尾
  baseUrl = baseUrl.replace(/\/$/, ""); 
  if (!baseUrl.endsWith('/v1')) {
    baseUrl += '/v1';
  }

  const apiUrl = `${baseUrl}/chat/completions`;
  console.log(`[Brain] 🧠 Joy 正在接入: ${apiUrl}`);

  try {
    const response = await fetch(apiUrl, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "Accept": "application/json" // 明确要求返回 JSON
      },
      body: JSON.stringify({
        model: model,
        messages: [{ role: "user", content: prompt }]
      })
    });

    const responseText = await response.text();

    // 诊断：如果是网页，直接打印前100个字符帮指挥官判断
    if (responseText.trim().toLowerCase().startsWith("<!doctype") || responseText.trim().startsWith("<html")) {
      console.error("🚨 [Brain] 地址填错了！服务器返回的是网页。");
      console.error("内容片段:", responseText.substring(0, 100).replace(/\n/g, ""));
      throw new Error("API_ENDPOINT_CONFIG_ERROR");
    }

    if (!response.ok) {
      console.error(`🚨 [Brain] HTTP 错误 ${response.status}:`, responseText);
      throw new Error(`HTTP_${response.status}`);
    }

    const data = JSON.parse(responseText);
    return data.choices?.[0]?.message?.content || "Joy 陷入了沉思，没有回复。";

  } catch (error) {
    console.error("❌ Joy 接入大脑失败:", error.message);
    throw error;
  }
}