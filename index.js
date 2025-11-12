const express = require('express');
const axios = require('axios');
const supabase = require('./config/supabase');
const { dateToTimestamp, formatDate, getDates } = require('./utils');
const { sendTelegramNotification } = require('./bot');
const { SMA } = require('technicalindicators');
const { checkAllDarvas } = require('./darvas');


const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(express.json());


// ─── 1. Lấy danh sách mã theo dõi từ Supabase ─────────────────────────────────
async function getWatchedSymbols() {
  const { data, error } = await supabase
    .from('watched_symbols')
    .select('symbol')
    .order('created_at', { ascending: true });

  if (error) {
    console.error('Lỗi khi lấy danh sách mã:', error.message);
    throw new Error('Không thể lấy danh sách mã');
  }

  return data.map(row => row.symbol);
}

// ─── 2. Tính SMA hiệu quả hơn ─────────────────────────────────────────────────
function calculateSMA(prices, period) {
  const sma = SMA.calculate({ values: prices, period });
  // Đảm bảo độ dài bằng giá trị đầu vào, phần đầu là null
  const result = new Array(period - 1).fill(null).concat(sma);
  return result;
}

// ─── 3. Tính trung bình khối lượng hiệu quả hơn ────────────────────────────────
function calculateAvgVolume(volumes, period) {
  const avg = [];
  let sum = 0;

  for (let i = 0; i < volumes.length; i++) {
    sum += volumes[i];

    if (i < period - 1) {
      avg.push(null);
    } else {
      if (i >= period) {
        sum -= volumes[i - period];
      }
      avg.push(Number((sum / period).toFixed(2)));
    }
  }
  return avg;
}

// ─── 4. Chuyển dữ liệu ngày → tuần (đơn giản hóa) ────────────────────────────
function getWeeklyDataFromDaily(timestamps, closes, volumes, highs, lows) {
  const weeklyCloses = [];
  const weeklyVolumes = [];
  const weeklyHighs = [];
  const weeklyLows = [];
  const weeklyTimestamps = [];
  let lastWeek = null;

  for (let i = 0; i < timestamps.length; i++) {
    const date = new Date(timestamps[i] * 1000);
    const weekNum = getWeekNumber(date);

    if (lastWeek === null || weekNum !== lastWeek) {
      weeklyCloses.push(closes[i]);
      weeklyVolumes.push(volumes[i]);
      weeklyHighs.push(highs[i]);
      weeklyLows.push(lows[i]);
      weeklyTimestamps.push(timestamps[i]);
      lastWeek = weekNum;
    }
  }

  return {
    timestamps: weeklyTimestamps,
    closes: weeklyCloses,
    volumes: weeklyVolumes,
    highs: weeklyHighs,
    lows: weeklyLows
  };
}

function getWeekNumber(d) {
  d = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  return Math.ceil(((d - yearStart) / 86400000 + 1) / 7);
}

// ─── 5. 🚀 HÀM DARVAS THEO PINE SCRIPT: sát lý thuyết hơn ──────────────────────
function detectDarvasBoxes(
  timestamps,
  highs,
  lows,
  closes,
  ma10,
  ma20,
  ma50,
  volumes,
  avgVol20,
  boxPeriod = 5
) {
  const results = [];
  let currentTop = null;
  let currentBottom = null;
  let boxValidFrom = -1; // Chỉ số bar mà hộp bắt đầu có hiệu lực

  for (let i = 0; i < closes.length; i++) {
    // Khởi tạo hộp mới nếu chưa có và đủ điều kiện
    if (currentTop === null && i >= boxPeriod) {
      // Tìm đỉnh và đáy trong N ngày trước đó (hộp tiềm năng)
      const lookbackStart = i - boxPeriod;
      const lookbackEnd = i - 1;

      // Tính hộp: Top là high cao nhất, Bottom là low thấp nhất trong N ngày
      let tempTop = -Infinity;
      let tempBottom = Infinity;

      for (let j = lookbackStart; j <= lookbackEnd; j++) {
        if (highs[j] > tempTop) tempTop = highs[j];
        if (lows[j] < tempBottom) tempBottom = lows[j];
      }

      // Kiểm tra xem có phá vỡ đỉnh này trong N ngày tiếp theo không (giả lập)
      // Trong thực tế, Pine Script dùng `valuewhen(high > k1[1], high, 0)` và `barssince`
      // Ở đây, mình sẽ mô phỏng đơn giản hơn: nếu hiện tại > đỉnh N ngày trước -> bắt đầu hộp

      if (i > 0 && highs[i] > highs[i - 1]) { // Nếu có breakout
        // Kiểm tra nếu đỉnh trước đó là đỉnh cao nhất trong N ngày
        const prevHighsSlice = highs.slice(i - boxPeriod, i);
        const highestHigh = Math.max(...prevHighsSlice);

        if (highs[i - 1] === highestHigh) {
          currentTop = highestHigh;
          currentBottom = Math.min(...lows.slice(i - boxPeriod, i));
          boxValidFrom = i; // Hộp bắt đầu có hiệu lực từ bar hiện tại
        }
      }
    }

    // Nếu có hộp đang hoạt động, kiểm tra tín hiệu mua/bán
    let isBasicBuy = false;
    let isBasicSell = false;
    let isConfirmedBuy = false;
    let isConfirmedSell = false;

    if (currentTop !== null && i >= boxValidFrom) {
      isBasicBuy = closes[i] > currentTop;
      isBasicSell = closes[i] < currentBottom;

      // Xác nhận xu hướng tăng: giá > MA20 > MA50
      const isUptrend = ma20[i] !== null && ma50[i] !== null && closes[i] > ma20[i] && ma20[i] > ma50[i];
      // Xác nhận khối lượng
      const isHighVol = avgVol20[i] && volumes[i] > avgVol20[i];

      isConfirmedBuy = isBasicBuy && isUptrend && isHighVol;
      isConfirmedSell = isBasicSell && ma20[i] !== null && closes[i] < ma20[i];
    }

    results.push({
      date: new Date(timestamps[i] * 1000).toISOString().split('T')[0],
      close: closes[i],
      volume: volumes[i],
      top: currentTop,
      bottom: currentBottom,
      ma10: ma10[i],
      ma20: ma20[i],
      ma50: ma50[i],
      avgVol20: avgVol20[i],
      isBasicBuy,
      isBasicSell,
      isConfirmedBuy,
      isConfirmedSell
    });
  }

  return results;
}

// ─── 6. Lấy & xử lý dữ liệu cho một mã cổ phiếu ───────────────────────────────
async function checkMASingle(symbol, resolution = '1D') {
  try {
    if (resolution === '1D') console.log(`\n🔄 Đang xử lý mã: ${symbol}`);

    let fromDate, endDate;
    if (resolution === '1W') {
      const { oneYearAgo, today } = getDates();
      fromDate = dateToTimestamp(formatDate(oneYearAgo));
      endDate = dateToTimestamp(formatDate(today));
    } else {
      const { threeMonthsAgo, today } = getDates();
      fromDate = dateToTimestamp(formatDate(threeMonthsAgo));
      endDate = dateToTimestamp(formatDate(today));
    }

    const API_URL = `https://api.24hmoney.vn/tradingview/history?symbol=${symbol}&resolution=1D&from=${fromDate}&to=${endDate}`;

    const { data } = await axios.get(API_URL, {
      timeout: 10000,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MA-Darvas Checker/1.0)' }
    });

    if (data.s !== 'ok') {
      throw new Error(`Lỗi API: ${data.s}`);
    }

    let { t, c, o, h, l, v } = data;

    if (resolution === '1W') {
      const weeklyData = getWeeklyDataFromDaily(t, c, v, h, l);
      t = weeklyData.timestamps;
      c = weeklyData.closes;
      v = weeklyData.volumes;
      h = weeklyData.highs;
      l = weeklyData.lows;
    }

    // Tính các chỉ báo
    const ma10 = calculateSMA(c, 10);
    const ma20 = calculateSMA(c, 20);
    const ma50 = calculateSMA(c, 50);
    const avgVol20 = calculateAvgVolume(v, 20);

    const lastIndex = c.length - 1;
    const currentPrice = c[lastIndex];
    const currentVolume = v[lastIndex];
    const currentAvgVol = avgVol20[lastIndex];

    const isBelowMA10 = ma10[lastIndex] !== null && currentPrice < ma10[lastIndex];
    const isBelowMA20 = ma20[lastIndex] !== null && currentPrice < ma20[lastIndex];
    const isBelowMA50 = ma50[lastIndex] !== null && currentPrice < ma50[lastIndex];
    const isBelowAll = isBelowMA10 && isBelowMA20 && isBelowMA50;

    const isHighVolume = currentAvgVol && currentVolume > currentAvgVol;

    const isBullish =
      ma10[lastIndex] &&
      ma20[lastIndex] &&
      ma50[lastIndex] &&
      currentPrice > ma10[lastIndex] &&
      ma10[lastIndex] > ma20[lastIndex] &&
      ma20[lastIndex] > ma50[lastIndex];

    return {
      symbol,
      resolution,
      currentPrice,
      currentVolume,
      currentAvgVol,
      isHighVolume,
      isBelowMA10,
      isBelowMA20,
      isBelowMA50,
      isBelowAll,
      isBullish,
      timestamps: t,
      closes: c,
      highs: h,
      lows: l,
      volumes: v,
      ma10,
      ma20,
      ma50,
      avgVol20
    };
  } catch (err) {
    console.error(`❌ Lỗi khi xử lý ${symbol}:`, err.message);
    return {
      symbol,
      resolution,
      error: err.message,
      timestamps: [],
      closes: [],
      highs: [],
      lows: [],
      volumes: [],
      ma10: [],
      ma20: [],
      ma50: [],
      avgVol20: []
    };
  }
}

// ─── 7. 🧠 Logic quét chính: Darvas + tín hiệu MA bổ sung ─────────────────────
async function checkAllMA() {
  const symbols = await getWatchedSymbols();
  console.log(`🔍 Đang kiểm tra ${symbols.length} mã cổ phiếu...`);

  for (const symbol of symbols) {
    const dailyResult = await checkMASingle(symbol, '1D');
    if (dailyResult.error) continue;

    const {
      timestamps,
      highs,
      lows,
      closes,
      volumes,
      ma10,
      ma20,
      ma50,
      avgVol20,
      isBullish,
      currentPrice,
      currentVolume,
      currentAvgVol,
      isHighVolume,
      isBelowMA10,
      isBelowMA20,
      isBelowMA50,
      isBelowAll
    } = dailyResult;

    // ─── 🚀 TÍN HIỆU DARVAS THEO PINE SCRIPT ────────────────────────────────────
    const darvasSignals = detectDarvasBoxes(
      timestamps,
      highs,
      lows,
      closes,
      ma10,
      ma20,
      ma50,
      volumes,
      avgVol20,
      5
    );

    const latest = darvasSignals[darvasSignals.length - 1];

    if (latest) {
      if (latest.isConfirmedBuy) {
        const message = `
          🟢 DARVAS + MA + KHỐI LƯỢNG XÁC NHẬN MUA
          📌 ${symbol} | ${latest.date}
          💰 Giá: ${latest.close.toFixed(2)} > Đỉnh hộp: ${latest.top.toFixed(2)}
          📊 Xác nhận:
            • Xu hướng tăng (MA20 > MA50): ✅
            • KL > TB 20 ngày: ${latest.avgVol20 && latest.volume > latest.avgVol20 ? '✅' : '❌'} (${latest.volume.toFixed(0)} vs ${latest.avgVol20?.toFixed(0) || 'N/A'})
          🎯 KHUYẾN NGHỊ: MUA — Tín hiệu mạnh, đa yếu tố xác nhận
          `;
        console.log(message);
        await sendTelegramNotification(message);
      }

      if (latest.isConfirmedSell) {
        const message = `
          🔴 DARVAS + MA XÁC NHẬN BÁN
          📌 ${symbol} | ${latest.date}
          💰 Giá: ${latest.close.toFixed(2)} < Đáy hộp: ${latest.bottom.toFixed(2)}
          📉 Xác nhận:
            • Dưới MA20: ✅ (${latest.close.toFixed(2)} < ${latest.ma20?.toFixed(2) || 'N/A'})
          🎯 KHUYẾN NGHỊ: BÁN / DỪNG LỖ — Ưu tiên bảo toàn vốn
          `;
        console.log(message);
        await sendTelegramNotification(message);
      }
    }

    // ─── 📌 CÁC TÍN HIỆU DỰA TRÊN MA (ĐỘC LẬP VỚI DARVAS) ──────────────────────
    // Dùng làm tham khảo hoặc fallback truyền thống

    // 1️⃣ Xu hướng giảm mạnh: dưới MA10, MA20, MA50 (cả ngày & tuần)
    if (isBelowAll) {
      const weeklyResult = await checkMASingle(symbol, '1W');
      const { isBelowMA10: isBelowMA10W, isBelowMA20: isBelowMA20W } = weeklyResult;

      if (isBelowMA10W && isBelowMA20W) {
        const message = `
          ⚠️ ${symbol} — Xu hướng giảm mạnh (Ngày & Tuần)
          📉 Dưới MA10, MA20, MA50 trên cả hai khung thời gian
          📊 Khối lượng: ${currentVolume.toFixed(2)} | TB 20 ngày: ${currentAvgVol?.toFixed(2)}
            KL > TB? ${isHighVolume ? '✅ Có' : '❌ Không'}

          🎯 KẾT LUẬN:
            ===> KHUYẾN NGHỊ: BÁN (Tín hiệu yếu rõ rệt)
          `;
        console.log(message);
        await sendTelegramNotification(message);
      }
    }

    // 2️⃣ Tín hiệu bán trung gian: dưới MA10 & MA20 ngày (xác nhận tuần)
    else if (isBelowMA10 && isBelowMA20) {
      const weeklyResult = await checkMASingle(symbol, '1W');
      const {
        isBelowMA10: isBelowMA10W,
        isBelowMA20: isBelowMA20W,
        isHighVolume: isHighVolumeW,
        currentAvgVol: currentAvgVolW,
        currentVolume: currentVolumeW
      } = weeklyResult;

      if (isBelowMA10W && isBelowMA20W) {
        const message = `
          🔍 ${symbol} — Đồng thuận giảm được xác nhận
          ✅ Dưới MA10 (Ngày+Tuần) & MA20 (Ngày+Tuần)
          📊 KL ngày: ${currentVolumeW.toFixed(2)} | TB 20 ngày: ${currentAvgVolW?.toFixed(2)}
            Bùng nổ KL? ${isHighVolumeW ? '✅ Có' : '❌ Không'}

          🎯 KẾT LUẬN:
            ===> KHUYẾN NGHỊ: BÁN ${isHighVolumeW ? '(Mạnh hơn do bùng nổ khối lượng)' : ''}
          `;
        console.log(message);
        await sendTelegramNotification(message);
      }

      if (isBelowMA10W && !isBelowMA20W) {
        const message = `
        🔍 ${symbol} — Tín hiệu tuần hỗn hợp
        ✅ Dưới MA10 (Ngày+Tuần) & MA20 (ngày)
        ❌ Nhưng *trên* MA20 (tuần) → có thể là hỗ trợ

        📊 KL ngày: ${currentVolumeW.toFixed(2)} | TB 20 ngày: ${currentAvgVolW?.toFixed(2)}
          Bùng nổ KL? ${isHighVolumeW ? '✅ Có' : '❌ Không'}

        🎯 KẾT LUẬN:
          ===> KHUYẾN NGHỊ: BÁN 1 PHẦN ${isHighVolumeW ? '(Mạnh hơn do bùng nổ khối lượng)' : ''}
        `;
        console.log(message);
        await sendTelegramNotification(message);
      }
    }

    // 3️⃣ Tín hiệu tăng mạnh: MA dốc + khối lượng (chưa có tín hiệu Darvas)
    if (isBullish && isHighVolume) {
      const weeklyResult = await checkMASingle(symbol, '1W');
      const { isBullish: isBullishW } = weeklyResult;

      if (isBullishW) {
        const message = `
🚀 ${symbol} — Xu hướng tăng mạnh (MA10 > MA20 > MA50 + KL)
📈 Giá: ${currentPrice.toFixed(2)}
📊 Khối lượng: ${currentVolume.toFixed(2)} > TB 20 ngày (${currentAvgVol?.toFixed(2)})

🎯 KẾT LUẬN:
   ===> KHUYẾN NGHỊ: CÂN NHẮC MUA (Xu hướng mạnh có hỗ trợ khối lượng — theo dõi breakout Darvas hoặc hồi về MA)
`;
        console.log(message);
        await sendTelegramNotification(message);
      }
    }
  }

  console.log('\n✅ Hoàn tất quét.');
}

// ─── 8. Chạy chương trình ─────────────────────────────────────────────────────
// checkAllMA().catch(err => {
//   console.error('❌ Lỗi toàn cục:', err);
//   process.exit(1);
// });

// checkAllDarvas().catch(err => {
//   console.error('❌ Lỗi toàn cục Darvas:', err);
//   process.exit(1);
// });





// API endpoint: /api/check-ma
app.get('/api/check-ma', async (req, res) => {
  try {
    console.log('Bắt đầu xử lý /api/check-ma');
    await checkAllMA();
    await checkAllDarvas();
    console.log('Hoàn tất xử lý /api/check-ma');

    // ✅ Gửi phản hồi về cho client
    res.status(200).json({
      success: true,
      message: 'Quét MA và Darvas hoàn tất.'
    });

  } catch (error) {
    console.error('Lỗi khi xử lý API:', error.message);

    // ✅ Gửi phản hồi lỗi về cho client
    res.status(500).json({
      success: false,
      message: 'Đã xảy ra lỗi trong quá trình xử lý.',
      error: error.message // Có thể bỏ dòng này trong môi trường production để bảo mật
    });
  }
});



// Khởi động server
app.listen(PORT, () => {
  console.log(`🚀 Server đang chạy tại http://localhost:${PORT}`);
  console.log(`📊 API endpoint: GET /api/check-ma`);
  console.log(`📊 API endpoint: GET /api/check-ma/:symbol`);
});