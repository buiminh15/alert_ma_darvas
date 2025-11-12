const axios = require('axios');
require('dotenv').config();

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const TELEGRAM_BOT_TOKEN_DARVAS = process.env.TELEGRAM_BOT_TOKEN_DARVAS;

async function sendTelegramNotification(message, isDarvasRoom = false) {
  if (!TELEGRAM_BOT_TOKEN || (!TELEGRAM_CHAT_ID && !TELEGRAM_BOT_TOKEN_DARVAS)) {
    console.error('Lỗi: TELEGRAM_BOT_TOKEN hoặc cả hai TELEGRAM_CHAT_ID đều chưa được thiết lập trong biến môi trường.');
    return;
  }

  // 3. Chọn chat_id dựa trên tham số isDarvasRoom
  const bot = isDarvasRoom ? TELEGRAM_BOT_TOKEN_DARVAS : TELEGRAM_BOT_TOKEN;

  if (!bot) {
    console.error(`Lỗi: No bot`);
    return;
  }

  // 4. Sửa URL (loại bỏ dấu cách)
  const url = `https://api.telegram.org/bot${bot}/sendMessage`;

  try {
    await axios.post(url, {
      text: message,
      chat_id: TELEGRAM_CHAT_ID,
      parse_mode: "Markdown"
    });
    console.log(`Notification sent to Telegram`);
  } catch (error) {
    if (error.response) {
      console.error("Telegram API Error:", error.response.status, error.response.statusText);
      console.error("Response data:", error.response.data);
    } else {
      console.error("Axios Error:", error.message);
    }
  }
}

module.exports = { sendTelegramNotification };