import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import admin from 'firebase-admin';
import { getFirestore } from 'firebase-admin/firestore';
import * as XLSX from 'xlsx';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const configPath = path.join(__dirname, 'firebase-applet-config.json');
const firebaseConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));

if (!admin.apps.length) {
  admin.initializeApp({
    projectId: firebaseConfig.projectId,
  });
}

const db = getFirestore(admin.app(), firebaseConfig.firestoreDatabaseId);
const app = express();
app.use(express.json({ limit: '10mb' }));

const SOURCES_META = {
  haravan: { label: 'Haravan Website (Đơn hàng & Doanh thu)' },
  meta_ads: { label: 'Meta Ads (Facebook / Instagram)' },
  google_ads: { label: 'Google Ads' },
  ga4: { label: 'Google Analytics 4 (Traffic Web)' },
  google_drive: { label: 'Tài chính (Google Drive / Sheets)' },
};

const TEAM_EMAILS = new Set(['phatnguyen0595@gmail.com', 'hoainguyen0997@gmail.com', 'dambaotram2305@gmail.com']);

async function resolveWorkspaceUid(user) {
  if (user?.email && TEAM_EMAILS.has(user.email) && user.email_verified) {
    const connSample = await db.collection('connections').limit(1).get();
    if (!connSample.empty) return connSample.docs[0].data().ownerId;
    const metricSample = await db.collection('daily_metrics').limit(1).get();
    if (!metricSample.empty) return metricSample.docs[0].data().ownerId;
  }
  return user.uid;
}

async function requireAuth(req, res, next) {
  try {
    const authHeader = req.headers.authorization || '';
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!match) {
      return res.status(401).json({ error: 'Vui lòng đăng nhập Google để tiếp tục.' });
    }
    const decoded = await admin.auth().verifyIdToken(match[1]);
    req.user = decoded;
    req.workspaceUid = await resolveWorkspaceUid(decoded);
    return next();
  } catch (err) {
    return res.status(401).json({ error: 'Phiên đăng nhập không hợp lệ hoặc đã hết hạn.' });
  }
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, service: 'pukivn-dashboard' });
});

app.get('/api/workspace', requireAuth, (req, res) => {
  res.json({ workspaceOwnerId: req.workspaceUid, email: req.user.email });
});

app.post('/api/connections', requireAuth, async (req, res) => {
  try {
    const uid = req.workspaceUid || req.user.uid;
    const { source, accountRef = '', token = '', enabled = true } = req.body || {};
    if (!SOURCES_META[source]) {
      return res.status(400).json({ error: 'Nguồn dữ liệu không hợp lệ.' });
    }

    const docId = `${uid}_${source}`;
    const existingSecretSnap = await db.collection('integration_secrets').doc(docId).get();
    const hasNewToken = typeof token === 'string' && token.trim().length > 0;
    const hasSecret = hasNewToken || existingSecretSnap.exists;

    if (hasNewToken) {
      await db.collection('integration_secrets').doc(docId).set({
        ownerId: uid,
        source,
        token: token.trim(),
        updatedAt: new Date().toISOString(),
      });
    }

    const isConfigured = Boolean(accountRef.trim() || hasSecret);
    await db.collection('connections').doc(docId).set(
      {
        ownerId: uid,
        source,
        label: SOURCES_META[source].label,
        enabled: Boolean(enabled),
        status: isConfigured ? 'connected' : 'not_configured',
        accountRef: accountRef.trim().slice(0, 500),
        hasSecret,
        lastError: '',
      },
      { merge: true }
    );

    return res.json({ ok: true, source, status: isConfigured ? 'connected' : 'not_configured' });
  } catch (err) {
    console.error('Save connection error:', err);
    return res.status(500).json({ error: 'Không thể lưu cấu hình kết nối.' });
  }
});

app.delete('/api/connections/:source', requireAuth, async (req, res) => {
  try {
    const uid = req.workspaceUid || req.user.uid;
    const { source } = req.params;
    if (!SOURCES_META[source]) {
      return res.status(400).json({ error: 'Nguồn dữ liệu không hợp lệ.' });
    }
    const docId = `${uid}_${source}`;
    await db.collection('integration_secrets').doc(docId).delete();
    await db.collection('connections').doc(docId).set(
      {
        ownerId: uid,
        source,
        label: SOURCES_META[source].label,
        enabled: false,
        status: 'not_configured',
        accountRef: '',
        hasSecret: false,
        lastError: '',
      },
      { merge: true }
    );
    return res.json({ ok: true });
  } catch (err) {
    console.error('Delete connection error:', err);
    return res.status(500).json({ error: 'Không thể xóa kết nối.' });
  }
});

function parseCsvRows(csvText) {
  const lines = csvText.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) return [];
  const headers = lines[0].split(',').map((h) => h.trim().toLowerCase().replace(/^"|"$/g, ''));
  return lines.slice(1).map((line) => {
    const cols = line.split(',').map((c) => c.trim().replace(/^"|"$/g, ''));
    const row = { _cols: cols };
    headers.forEach((h, idx) => {
      if (h) row[h] = cols[idx] ?? '';
    });
    return row;
  });
}

function extractDriveFileId(urlOrId) {
  const s = String(urlOrId || '').trim();
  const gidMatch = s.match(/[?&#]gid=([0-9]+)/);
  const gid = gidMatch ? gidMatch[1] : null;
  const mFolder = s.match(/\/drive\/(?:u\/\d+\/)?folders\/([a-zA-Z0-9-_]+)/);
  if (mFolder) return { id: mFolder[1], kind: 'folder', gid: null };
  const m1 = s.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  if (m1) return { id: m1[1], kind: 'sheet', gid };
  const m2 = s.match(/\/file\/d\/([a-zA-Z0-9-_]+)/);
  if (m2) return { id: m2[1], kind: 'file', gid: null };
  const m3 = s.match(/[?&]id=([a-zA-Z0-9-_]+)/);
  if (m3) return { id: m3[1], kind: 'file', gid: null };
  if (/^[a-zA-Z0-9-_]{20,}$/.test(s)) return { id: s, kind: 'file', gid: null };
  return null;
}

async function listPublicDriveFolder(folderId) {
  const resp = await fetch(`https://drive.google.com/embeddedfolderview?id=${encodeURIComponent(folderId)}`);
  if (!resp.ok) throw new Error(`Không thể mở thư mục Google Drive (HTTP ${resp.status})`);
  const html = await resp.text();
  const items = [];
  const re = /<a[^>]+href="https:\/\/drive\.google\.com\/(file\/d\/|drive\/folders\/|spreadsheets\/d\/)([a-zA-Z0-9_-]+)[^"]*"[^>]*>([\s\S]*?)<\/a>/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    const kind = m[1].includes('folders') ? 'folder' : (m[1].includes('spreadsheets') ? 'sheet' : 'file');
    const id = m[2];
    const name = m[3].replace(/<[^>]+>/g, '').trim();
    if (name && !items.some((x) => x.id === id)) {
      items.push({ kind, id, name });
    }
  }
  return items;
}

function parseKqkdWorkbook(buffer) {
  const wb = XLSX.read(buffer, { type: 'buffer' });
  const sheetName = wb.SheetNames.includes('BCDT') ? 'BCDT' : wb.SheetNames[0];
  const rows = XLSX.utils.sheet_to_json(wb.Sheets[sheetName], { header: 1, defval: null });

  const dailyTotals = new Map();
  const fileDays = new Set();
  let currentMonth = null;
  let currentYear = null;
  let inTable = false;
  let luongInTable = 0;

  for (const r of rows) {
    const c0 = r[0] !== null && r[0] !== undefined ? String(r[0]).trim() : '';

    const periodMatch = c0.match(/Kỳ:\s*(\d{1,2})\s*\/\s*(\d{4})/i);
    if (periodMatch) {
      currentMonth = periodMatch[1].padStart(2, '0');
      currentYear = periodMatch[2];
      inTable = false;
      continue;
    }

    if (c0.toUpperCase() === 'NGÀY') {
      inTable = true;
      continue;
    }

    if (c0.toUpperCase() === 'TỔNG') {
      inTable = false;
      continue;
    }

    if (inTable && currentMonth && currentYear && /^\d{1,2}$/.test(c0)) {
      const dayNum = Number(c0);
      if (dayNum < 1 || dayNum > 31) continue;
      const dateStr = `${currentYear}-${currentMonth}-${String(dayNum).padStart(2, '0')}`;

      const thuTong = Number(r[1] || 0) || 0;
      const chiTong = Number(r[5] || 0) || 0;
      const hangCols = [6, 7, 8, 9, 10].reduce((sum, idx) => sum + (Number(r[idx] || 0) || 0), 0);
      const qcaoCol = Number(r[14] || 0) || 0;
      const luongCol = Number(r[16] || 0) || 0;
      luongInTable += luongCol;
      const operatingCost = Math.max(0, chiTong - hangCols - qcaoCol);

      if (thuTong === 0 && chiTong === 0) continue;

      const prev = dailyTotals.get(dateStr) || {
        date: dateStr,
        branchRevenue: 0,
        cogs: 0,
        operatingCost: 0,
        kqkdAds: 0,
      };
      prev.branchRevenue += thuTong;
      prev.cogs += hangCols;
      prev.operatingCost += operatingCost;
      prev.kqkdAds += qcaoCol;
      dailyTotals.set(dateStr, prev);
      fileDays.add(dateStr);
    }
  }

  if (luongInTable === 0 && wb.Sheets['BẢNG LƯƠNG'] && fileDays.size > 0) {
    const lRows = XLSX.utils.sheet_to_json(wb.Sheets['BẢNG LƯƠNG'], { header: 1, defval: null });
    let payrollRaw = 0;
    for (const r of lRows) {
      if (String(r[4] || '').trim().toUpperCase() === 'TỔNG' && typeof r[5] === 'number') {
        payrollRaw = r[5];
        break;
      }
    }
    if (payrollRaw > 0) {
      const payrollVnd = payrollRaw < 1000000 ? payrollRaw * 1000 : payrollRaw;
      const perDay = Math.round(payrollVnd / fileDays.size);
      for (const d of fileDays) {
        dailyTotals.get(d).operatingCost += perDay;
      }
    }
  }

  return Array.from(dailyTotals.values());
}

app.post('/api/upload-kqkd', requireAuth, async (req, res) => {
  try {
    const uid = req.workspaceUid || req.user.uid;
    const { filename = 'KQKD.xlsx', contentBase64 } = req.body || {};
    if (!contentBase64 || typeof contentBase64 !== 'string') {
      return res.status(400).json({ error: 'Thiếu dữ liệu file Excel.' });
    }

    const buffer = Buffer.from(contentBase64, 'base64');
    const parsedDays = parseKqkdWorkbook(buffer);
    if (parsedDays.length === 0) {
      return res.status(400).json({
        error: 'Không tìm thấy dữ liệu ngày trong sheet BCDT. Hãy kiểm tra đúng mẫu file KQKD - PUKI.',
      });
    }

    const nowIso = new Date().toISOString();
    const batch = db.batch();
    for (const item of parsedDays) {
      const ref = db.collection('daily_metrics').doc(`${uid}_${item.date}`);
      const snap = await ref.get();
      const prev = snap.exists ? snap.data() : {};
      const haravanRevenue = prev.haravanRevenue ?? 0;
      const revenue = haravanRevenue > 0 ? haravanRevenue : (item.branchRevenue > 0 ? item.branchRevenue : (prev.revenue ?? 0));
      const googleAdsSpend = prev.googleAdsSpend ?? 0;
      const metaAdsSpend = prev.metaAdsSpend ?? 0;
      const netProfit = revenue - item.cogs - item.operatingCost - googleAdsSpend - metaAdsSpend;

      batch.set(ref, {
        ownerId: uid,
        date: item.date,
        revenue,
        branchRevenue: item.branchRevenue,
        haravanRevenue,
        orders: prev.orders ?? 0,
        warrantyOrders: prev.warrantyOrders ?? 0,
        staffRevenue: prev.staffRevenue ?? {},
        trafficSessions: prev.trafficSessions ?? 0,
        googleAdsSpend,
        metaAdsSpend,
        cogs: item.cogs,
        operatingCost: item.operatingCost,
        hasKqkd: true,
        netProfit,
        updatedAt: nowIso,
      });
    }

    batch.set(
      db.collection('connections').doc(`${uid}_google_drive`),
      {
        ownerId: uid,
        source: 'google_drive',
        label: SOURCES_META.google_drive.label,
        enabled: true,
        status: 'connected',
        lastSyncedAt: nowIso,
        lastError: '',
      },
      { merge: true }
    );

    batch.set(db.collection('sync_logs').doc(), {
      ownerId: uid,
      triggeredBy: 'upload_kqkd',
      status: 'success',
      message: `Đã nhập file ${String(filename).slice(0, 80)} (${parsedDays.length} ngày có phát sinh thu/chi).`,
      recordsUpdated: parsedDays.length,
      createdAt: nowIso,
    });

    await batch.commit();
    return res.json({ ok: true, recordsUpdated: parsedDays.length });
  } catch (err) {
    console.error('Upload KQKD error:', err);
    return res.status(500).json({ error: 'Không thể đọc file Excel KQKD.' });
  }
});

app.post('/api/import-prebuilt-kqkd', requireAuth, async (req, res) => {
  try {
    if (!TEAM_EMAILS.has(req.user.email) || !req.user.email_verified) {
      return res.status(403).json({ error: 'Tài khoản không có quyền nạp dữ liệu KQKD nội bộ này.' });
    }
    const dataPath = path.join(__dirname, 'server_data', 'kqkd_2026.json');
    if (!fs.existsSync(dataPath)) {
      return res.status(404).json({ error: 'Không tìm thấy dữ liệu KQKD 2026.' });
    }
    const parsedDays = JSON.parse(fs.readFileSync(dataPath, 'utf8'));
    const uid = req.workspaceUid || req.user.uid;
    const nowIso = new Date().toISOString();

    for (let i = 0; i < parsedDays.length; i += 400) {
      const chunk = parsedDays.slice(i, i + 400);
      const batch = db.batch();
      for (const item of chunk) {
        const ref = db.collection('daily_metrics').doc(`${uid}_${item.date}`);
        const snap = await ref.get();
        const prev = snap.exists ? snap.data() : {};
        const haravanRevenue = prev.haravanRevenue ?? 0;
        const revenue = haravanRevenue > 0 ? haravanRevenue : item.branchRevenue;
        const googleAdsSpend = prev.googleAdsSpend ?? 0;
        const metaAdsSpend = prev.metaAdsSpend ?? 0;
        const netProfit = revenue - item.cogs - item.operatingCost - googleAdsSpend - metaAdsSpend;

        batch.set(ref, {
          ownerId: uid,
          date: item.date,
          revenue,
          branchRevenue: item.branchRevenue,
          haravanRevenue,
          orders: prev.orders ?? 0,
          warrantyOrders: prev.warrantyOrders ?? 0,
          staffRevenue: prev.staffRevenue ?? {},
          trafficSessions: prev.trafficSessions ?? 0,
          googleAdsSpend,
          metaAdsSpend,
          cogs: item.cogs,
          operatingCost: item.operatingCost,
          hasKqkd: true,
          netProfit,
          updatedAt: nowIso,
        });
      }
      await batch.commit();
    }

    await db.collection('connections').doc(`${uid}_google_drive`).set(
      {
        ownerId: uid,
        source: 'google_drive',
        label: SOURCES_META.google_drive.label,
        enabled: true,
        status: 'connected',
        accountRef: 'KQKD - PUKI THÁNG 01-11.2026.xlsx (Đã nạp từ Google Drive)',
        lastSyncedAt: nowIso,
        lastError: '',
      },
      { merge: true }
    );

    await db.collection('sync_logs').add({
      ownerId: uid,
      triggeredBy: 'drive_import',
      status: 'success',
      message: `Đã nạp toàn bộ 11 tháng KQKD 2026 (01/2026–11/2026, ${parsedDays.length} ngày) từ Google Drive.`,
      recordsUpdated: parsedDays.length,
      createdAt: nowIso,
    });

    return res.json({ ok: true, recordsUpdated: parsedDays.length });
  } catch (err) {
    console.error('Import prebuilt KQKD error:', err);
    return res.status(500).json({ error: 'Không thể nạp dữ liệu KQKD 2026.' });
  }
});

function loadDefaultProductAnalytics() {
  const p = path.join(__dirname, 'server_data', 'product_analytics_default.json');
  if (!fs.existsSync(p)) return { products: [], months: [], costMap: {} };
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

app.get('/api/product-analytics', requireAuth, async (req, res) => {
  try {
    const uid = req.workspaceUid || req.user.uid;
    const docSnap = await db.collection('product_analytics').doc(uid).get();
    if (docSnap.exists) {
      const d = docSnap.data();
      return res.json({
        products: d.products || [],
        months: d.months || [],
        sourceLabel: d.sourceLabel || 'Dữ liệu đã upload',
        updatedAt: d.updatedAt || '',
      });
    }
    if (TEAM_EMAILS.has(req.user.email) && req.user.email_verified) {
      const def = loadDefaultProductAnalytics();
      return res.json({
        products: def.products || [],
        months: def.months || [],
        sourceLabel: 'Theo Sản Phẩm.xlsx & Doanh thu theo tháng.xlsx (từ Drive)',
        updatedAt: '',
      });
    }
    return res.json({ products: [], months: [], sourceLabel: '' });
  } catch (err) {
    console.error('Get product analytics error:', err);
    return res.status(500).json({ error: 'Không thể tải dữ liệu sản phẩm.' });
  }
});

app.post('/api/upload-product-analytics', requireAuth, async (req, res) => {
  try {
    const uid = req.workspaceUid || req.user.uid;
    const { kind, filename = 'data.xlsx', contentBase64 } = req.body || {};
    if (!['products', 'months'].includes(kind) || !contentBase64) {
      return res.status(400).json({ error: 'Thiếu dữ liệu file Excel.' });
    }
    const wb = XLSX.read(Buffer.from(contentBase64, 'base64'), { type: 'buffer' });
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: '' });
    const nowIso = new Date().toISOString();
    const ref = db.collection('product_analytics').doc(uid);
    const prevSnap = await ref.get();
    const prev = prevSnap.exists ? prevSnap.data() : {};

    if (kind === 'products') {
      const products = [];
      const costMap = {};
      const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
      for (let i = 1; i < rows.length; i += 1) {
        const r = rows[i];
        const name = String(r[0] || '').trim();
        const variant = String(r[1] || '').trim();
        const qty = Number(r[2] || 0) || 0;
        const gross = Number(r[3] || 0) || 0;
        const discount = Math.abs(Number(r[4] || 0) || 0);
        const net = Number(r[5] || 0) || 0;
        const cogs = Number(r[8] || 0) || 0;
        const profit = Number(r[9] || 0) || 0;
        const margin = Number(r[10] || 0) || 0;
        if (!name || qty <= 0) continue;
        const unitCost = Math.round(cogs / qty);
        const discountRate = gross > 0 ? discount / gross : 0;
        products.push({ name, variant, qty, gross, discount, net, cogs, profit, margin, unitCost, discountRate });
        if (variant) costMap[`${norm(name)}::${norm(variant)}`] = unitCost;
        if (!costMap[norm(name)]) costMap[norm(name)] = unitCost;
      }
      await ref.set(
        {
          ownerId: uid,
          products,
          costMap,
          months: prev.months || [],
          sourceLabel: String(filename).slice(0, 100),
          updatedAt: nowIso,
        },
        { merge: true }
      );
      return res.json({ ok: true, count: products.length });
    }

    const months = [];
    for (let i = 1; i < rows.length; i += 1) {
      const r = rows[i];
      const period = String(r[0] || '').trim();
      if (!period) continue;
      const orders = Number(r[1] || 0) || 0;
      const gross = Number(r[2] || 0) || 0;
      const discount = Math.abs(Number(r[3] || 0) || 0);
      const net = Number(r[4] || 0) || 0;
      const invoiced = Number(r[7] || 0) || 0;
      const collected = Number(r[8] || 0) || 0;
      const returned = Math.abs(Number(r[9] || 0) || 0);
      const cogs = Number(r[10] || 0) || 0;
      const profit = Number(r[11] || 0) || 0;
      const margin = Number(r[12] || 0) || 0;
      months.push({
        period,
        orders,
        gross,
        discount,
        net,
        invoiced,
        collected,
        uncollected: Math.max(0, invoiced - collected),
        returned,
        cogs,
        profit,
        margin,
        discountRate: gross > 0 ? discount / gross : 0,
      });
    }
    await ref.set(
      {
        ownerId: uid,
        months,
        products: prev.products || [],
        costMap: prev.costMap || {},
        sourceLabel: String(filename).slice(0, 100),
        updatedAt: nowIso,
      },
      { merge: true }
    );
    return res.json({ ok: true, count: months.length });
  } catch (err) {
    console.error('Upload product analytics error:', err);
    return res.status(500).json({ error: 'Không thể đọc file Excel.' });
  }
});

async function runSyncForOwner(uid, triggeredBy = 'manual') {
  const nowIso = new Date().toISOString();
  const connSnap = await db.collection('connections').where('ownerId', '==', uid).get();
  const conns = {};
  connSnap.forEach((d) => {
    const data = d.data();
    conns[data.source] = data;
  });

    const dailyMap = new Map();
    const getDay = (date) => {
      if (!dailyMap.has(date)) {
        dailyMap.set(date, {
          date,
          haravanRevenue: 0,
          branchRevenue: 0,
          orders: 0,
          warrantyOrders: 0,
          warrantyRevenue: 0,
          haravanDiscount: 0,
          staffRevenue: {},
          trafficSessions: 0,
          hasTraffic: false,
          googleAdsSpend: 0,
          metaAdsSpend: 0,
          kqkdAds: 0,
          cogs: 0,
          operatingCost: 0,
          hasKqkd: false,
        });
      }
      return dailyMap.get(date);
    };

    const syncedSources = [];
    const errors = [];
    let haravanSummary = null;

    // 1. Haravan Orders API (full 2026 history from 2026-01-01, paginated 50/page up to 100 pages = 5000 orders)
    if (conns.haravan?.enabled && conns.haravan?.hasSecret) {
      try {
        const secretDoc = await db.collection('integration_secrets').doc(`${uid}_haravan`).get();
        const token = secretDoc.data()?.token;
        if (token) {
          const nowMs = Date.now();
          const since = new Date(Math.min(Date.parse('2026-01-01T00:00:00Z'), nowMs - 365 * 86400000)).toISOString();
          const branchMap = new Map();
          const ppfBranchMap = new Map();
          const macBranchMap = new Map();
          const otherIphoneBranchMap = new Map();
          const camBranchMap = new Map();
          const ipadBranchMap = new Map();
          const staffMap = new Map();
          const gatewayMap = new Map();
          const customerCounts = new Map();
          const customerOrderEvents = new Map();
          const heatmaps = {
            '2026': { all: {}, q1: {}, q5: {} },
            '90d': { all: {}, q1: {}, q5: {} },
            '30d': { all: {}, q1: {}, q5: {} },
          };
          const catBillCounts = new Map();
          const sameBillPairs = new Map();
          const catOfItem = (li) => {
            const s = `${li.title || ''} ${li.variant_title || ''}`.toLowerCase();
            if (s.includes('nhân viên') || s.includes('hoa hồng')) return null;
            if (s.includes('macbook')) return 'MacBook';
            if (s.includes('ipad')) return 'iPad';
            if (s.includes('máy ảnh') || s.includes('may anh') || s.includes('chụp hình') || s.includes('chup hinh')) return 'Máy ảnh';
            if (s.includes('đồng hồ') || s.includes('dong ho') || s.includes('watch')) return 'PPF Đồng hồ';
            if (s.includes('cường lực') || s.includes('cuong luc')) return 'Kính cường lực';
            if (s.includes('viền lens') || s.includes('lens camera')) return 'Viền lens Camera';
            if (s.includes('ốp lưng') || s.includes('op lung')) return 'Ốp lưng';
            if (s.includes('ppf') && (s.includes('17') || s.includes('18'))) return 'PPF iPhone 17/18';
            if (s.includes('ppf')) return 'PPF iPhone khác';
            return 'Phụ kiện khác';
          };
          const retentionDefs = [
            { key: '30d', label: '30 ngày', cutoffMs: nowMs - 30 * 86400000 },
            { key: '60d', label: '60 ngày', cutoffMs: nowMs - 60 * 86400000 },
            { key: '90d', label: '90 ngày', cutoffMs: nowMs - 90 * 86400000 },
            { key: '180d', label: '6 tháng', cutoffMs: nowMs - 180 * 86400000 },
            { key: '365d', label: '1 năm', cutoffMs: nowMs - 365 * 86400000 },
          ];
          const windowCustomerCounts = new Map(retentionDefs.map((w) => [w.key, new Map()]));
          let totalValidOrders = 0;
          let cancelledOrders = 0;
          let posOrders = 0;
          let webOrders = 0;

          const branchLabel = (locId, locName, sourceName) => {
            if (Number(locId) === 159344) return 'PukiVN Quận 1';
            if (Number(locId) === 1188410) return 'PukiVN Quận 5';
            if (Number(locId) === 1188414) return 'PukiVN Nha Trang';
            if (String(sourceName || '').toLowerCase() === 'web') return 'Website (pukivn.com)';
            return locName || 'Khác';
          };

          for (let page = 1; page <= 100; page += 1) {
            let resp = await fetch(
              `https://apis.haravan.com/com/orders.json?created_at_min=${encodeURIComponent(since)}&limit=50&page=${page}`,
              { headers: { Authorization: `Bearer ${token}` } }
            );
            if (resp.status === 429) {
              await new Promise((r) => setTimeout(r, 1200));
              resp = await fetch(
                `https://apis.haravan.com/com/orders.json?created_at_min=${encodeURIComponent(since)}&limit=50&page=${page}`,
                { headers: { Authorization: `Bearer ${token}` } }
              );
            }
            if (!resp.ok) throw new Error(`Haravan API HTTP ${resp.status}`);
            const payload = await resp.json();
            const orders = Array.isArray(payload?.orders) ? payload.orders : [];
            for (const ord of orders) {
              if (ord.cancelled_at) {
                cancelledOrders += 1;
                continue;
              }
              const createdMs = Date.parse(String(ord.created_at || ''));
              if (ord.customer?.id && Number.isFinite(createdMs)) {
                const cid = String(ord.customer.id);
                for (const w of retentionDefs) {
                  if (createdMs >= w.cutoffMs) {
                    const m = windowCustomerCounts.get(w.key);
                    m.set(cid, (m.get(cid) || 0) + 1);
                  }
                }
              }
              const orderTotal = Number(ord.total_price || 0);
              const lineItems = Array.isArray(ord.line_items) ? ord.line_items : [];
              const itemsText = lineItems.map((li) => `${li.title || ''} ${li.variant_title || ''}`).join(' ');
              const combined = `${ord.note || ''} ${ord.tags || ''} ${itemsText}`.toLowerCase();
              const isWarranty = combined.includes('bảo hành') || combined.includes('bao hanh') || /\bbh\b/i.test(combined);
              const isPpf1718 = lineItems.some((li) => {
                const s = `${li.title || ''} ${li.variant_title || ''}`.toLowerCase();
                return s.includes('ppf') && (s.includes('17') || s.includes('18')) && !s.includes('ipad') && !s.includes('macbook') && !s.includes('watch');
              });
              const isMacbook = lineItems.some((li) => {
                const s = `${li.title || ''} ${li.variant_title || ''}`.toLowerCase();
                return s.includes('macbook');
              });
              const isPpfOtherIphone = !isPpf1718 && lineItems.some((li) => {
                const s = `${li.title || ''} ${li.variant_title || ''}`.toLowerCase();
                return s.includes('ppf') && !s.includes('ipad') && !s.includes('macbook') && !s.includes('watch') && (s.includes('iphone') || s.includes('mobile'));
              });
              const isCamera = lineItems.some((li) => {
                const s = `${li.title || ''} ${li.variant_title || ''}`.toLowerCase();
                return s.includes('máy ảnh') || s.includes('may anh') || s.includes('chụp hình') || s.includes('chup hinh');
              });
              const isIpad = lineItems.some((li) => {
                const s = `${li.title || ''} ${li.variant_title || ''}`.toLowerCase();
                return s.includes('ipad');
              });
              const billCatSet = new Set();
              if (!isWarranty && orderTotal > 0) {
                for (const li of lineItems) {
                  const c = catOfItem(li);
                  if (c) billCatSet.add(c);
                }
                const billCats = Array.from(billCatSet);
                for (const cA of billCats) {
                  catBillCounts.set(cA, (catBillCounts.get(cA) || 0) + 1);
                  for (const cB of billCats) {
                    if (cA !== cB) {
                      const pk = `${cA}|||${cB}`;
                      sameBillPairs.set(pk, (sameBillPairs.get(pk) || 0) + 1);
                    }
                  }
                }
              }
              if (ord.customer?.id && Number.isFinite(createdMs)) {
                const cid = String(ord.customer.id);
                const evList = customerOrderEvents.get(cid) || [];
                evList.push({ ms: createdMs, isWarranty, isPpf1718, isMacbook, isPpfOtherIphone, isCamera, isIpad, orderTotal, cats: Array.from(billCatSet) });
                customerOrderEvents.set(cid, evList);
              }
              const date = Number.isFinite(createdMs)
                ? new Date(createdMs + 7 * 3600 * 1000).toISOString().slice(0, 10)
                : String(ord.created_at || '').slice(0, 10);
              if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < '2026-01-01') continue;

              if (Number.isFinite(createdMs)) {
                const adjVn = new Date(createdMs + (7 * 60 - 15) * 60 * 1000);
                const hmHour = adjVn.getUTCHours();
                const rawDay = adjVn.getUTCDay();
                const hmDay = rawDay === 0 ? 6 : rawDay - 1;
                if (hmHour >= 9 && hmHour <= 21) {
                  const hKey = `${hmHour}_${hmDay}`;
                  const addHm = (bucket) => {
                    bucket.all[hKey] = (bucket.all[hKey] || 0) + 1;
                    if (Number(ord.location_id) === 159344) bucket.q1[hKey] = (bucket.q1[hKey] || 0) + 1;
                    else if (Number(ord.location_id) === 1188410) bucket.q5[hKey] = (bucket.q5[hKey] || 0) + 1;
                  };
                  addHm(heatmaps['2026']);
                  if (createdMs >= nowMs - 90 * 86400000) addHm(heatmaps['90d']);
                  if (createdMs >= nowMs - 30 * 86400000) addHm(heatmaps['30d']);
                }
              }

              totalValidOrders += 1;
              const orderDiscount = Number(ord.total_discounts || 0);
              const day = getDay(date);
              day.orders += 1;
              day.haravanRevenue += orderTotal;
              day.haravanDiscount += orderDiscount;

              if (isWarranty) {
                day.warrantyOrders += 1;
                day.warrantyRevenue += orderTotal;
              }

              // Channel
              if (String(ord.source_name || '').toLowerCase() === 'pos') posOrders += 1;
              else webOrders += 1;

              // Branch breakdown
              const bName = branchLabel(ord.location_id, ord.location_name, ord.source_name);
              const bPrev = branchMap.get(bName) || { name: bName, orders: 0, revenue: 0, warrantyOrders: 0 };
              bPrev.orders += 1;
              bPrev.revenue += orderTotal;
              if (isWarranty) bPrev.warrantyOrders += 1;
              branchMap.set(bName, bPrev);

              const addBranch = (bMap) => {
                const prev = bMap.get(bName) || { name: bName, orders: 0, revenue: 0, warrantyOrders: 0 };
                prev.orders += 1;
                prev.revenue += orderTotal;
                if (isWarranty) prev.warrantyOrders += 1;
                bMap.set(bName, prev);
              };
              if (isPpf1718) addBranch(ppfBranchMap);
              if (isMacbook) addBranch(macBranchMap);
              if (isPpfOtherIphone) addBranch(otherIphoneBranchMap);
              if (isCamera) addBranch(camBranchMap);
              if (isIpad) addBranch(ipadBranchMap);

              // Staff breakdown (from line_items title containing 'Nhân viên', e.g. 'Trâm 10' = 10k, 'Trâm 20' = 20k)
              const staffItems = lineItems.filter((li) => String(li.title || '').toLowerCase().includes('nhân viên'));
              for (const staffItem of staffItems) {
                if (!staffItem.variant_title) continue;
                const rawStaff = String(staffItem.variant_title).trim();
                const match = rawStaff.match(/^(.*?)\s*(\d+(?:[.,]\d+)?)\s*k?$/i);
                const sName = (match ? match[1] : rawStaff.replace(/\s*\d+.*$/, '')).trim() || rawStaff;
                const numVal = match ? parseFloat(match[2].replace(',', '.')) : 0;
                const qty = Number(staffItem.quantity) || 1;
                const earned = Number.isFinite(numVal) && numVal > 0 ? numVal * 1000 * qty : 0;
                if (earned > 0) {
                  day.staffRevenue[sName] = (day.staffRevenue[sName] || 0) + earned;
                }
                const sPrev = staffMap.get(sName) || { name: sName, orders: 0, revenue: 0, warrantyOrders: 0 };
                sPrev.orders += 1;
                sPrev.revenue += orderTotal;
                if (isWarranty) sPrev.warrantyOrders += 1;
                staffMap.set(sName, sPrev);
              }

              // Payment gateway
              const gw = String(ord.gateway || ord.processing_method || 'Khác').trim() || 'Khác';
              const gPrev = gatewayMap.get(gw) || { name: gw, orders: 0, revenue: 0 };
              gPrev.orders += 1;
              gPrev.revenue += orderTotal;
              gatewayMap.set(gw, gPrev);

              // Customer repeat tracking
              if (ord.customer?.id) {
                const cid = String(ord.customer.id);
                customerCounts.set(cid, (customerCounts.get(cid) || 0) + 1);
              }
            }
            if (orders.length < 50) break;
          }

          let returningCustomers = 0;
          for (const cnt of customerCounts.values()) {
            if (cnt > 1) returningCustomers += 1;
          }

          const retentionByWindow = {};
          for (const w of retentionDefs) {
            const m = windowCustomerCounts.get(w.key);
            const unique = m.size;
            let returning = 0;
            for (const cnt of m.values()) {
              if (cnt > 1) returning += 1;
            }
            const retentionRate = unique > 0 ? Number(((returning / unique) * 100).toFixed(1)) : 0;
            const churnRate = unique > 0 ? Number((100 - retentionRate).toFixed(1)) : 0;
            retentionByWindow[w.key] = {
              label: w.label,
              uniqueCustomers: unique,
              returningCustomers: returning,
              retentionRate,
              churnRate,
            };
          }

          const buildProductChurn = (flagKey, warrantyDays, bMap) => {
            const retByWin = {};
            const warrantyMs = warrantyDays * 86400000;
            let totalUnique = 0;
            let totalReturning = 0;
            let totalWarranty = 0;
            for (const w of retentionDefs) {
              let unique = 0;
              let returning = 0;
              let warrantyCount = 0;
              for (const evList of customerOrderEvents.values()) {
                const paidInWindow = evList.filter((e) => e.ms >= w.cutoffMs && e[flagKey] && !e.isWarranty && e.orderTotal > 0);
                if (paidInWindow.length === 0) continue;
                unique += 1;
                const firstMs = Math.min(...paidInWindow.map((e) => e.ms));
                const hasPaidReturn = evList.some((e) => e.ms > firstMs && !e.isWarranty && e.orderTotal > 0);
                const hasWarrantyInPeriod = evList.some((e) => e.ms >= firstMs && e.ms <= firstMs + warrantyMs && e.isWarranty);
                if (hasPaidReturn) returning += 1;
                if (hasWarrantyInPeriod) warrantyCount += 1;
              }
              const retentionRate = unique > 0 ? Number(((returning / unique) * 100).toFixed(1)) : 0;
              const churnRate = unique > 0 ? Number((100 - retentionRate).toFixed(1)) : 0;
              retByWin[w.key] = {
                label: w.label,
                uniqueCustomers: unique,
                returningCustomers: returning,
                warrantyWithinPeriodCustomers: warrantyCount,
                retentionRate,
                churnRate,
              };
              if (w.key === '365d') {
                totalUnique = unique;
                totalReturning = returning;
                totalWarranty = warrantyCount;
              }
            }
            return {
              warrantyDays,
              uniqueCustomers: totalUnique,
              returningCustomers: totalReturning,
              warrantyWithinPeriodCustomers: totalWarranty,
              byBranch: Array.from(bMap.values()).sort((a, b) => b.revenue - a.revenue),
              retentionByWindow: retByWin,
            };
          };

          const sameBillTop = Array.from(sameBillPairs.entries())
            .map(([k, count]) => {
              const [from, to] = k.split('|||');
              const base = catBillCounts.get(from) || 1;
              return { from, to, count, baseCount: base, rate: Number(((count / base) * 100).toFixed(1)) };
            })
            .filter((x) => x.count >= 3)
            .sort((a, b) => b.count - a.count)
            .slice(0, 18);

          const nextVisitBase = new Map();
          const nextVisitPairs = new Map();
          for (const evList of customerOrderEvents.values()) {
            const paidVisits = evList.filter((e) => !e.isWarranty && e.orderTotal > 0 && Array.isArray(e.cats) && e.cats.length > 0);
            if (paidVisits.length < 2) continue;
            paidVisits.sort((a, b) => a.ms - b.ms);
            const seenFirstCats = new Set(paidVisits[0].cats);
            for (const cA of seenFirstCats) {
              nextVisitBase.set(cA, (nextVisitBase.get(cA) || 0) + 1);
            }
            const laterCats = new Set();
            for (let i = 1; i < paidVisits.length; i += 1) {
              for (const cB of paidVisits[i].cats) laterCats.add(cB);
            }
            for (const cA of seenFirstCats) {
              for (const cB of laterCats) {
                const pk = `${cA}|||${cB}`;
                nextVisitPairs.set(pk, (nextVisitPairs.get(pk) || 0) + 1);
              }
            }
          }
          const nextVisitTop = Array.from(nextVisitPairs.entries())
            .map(([k, count]) => {
              const [from, to] = k.split('|||');
              const base = nextVisitBase.get(from) || 1;
              return { from, to, count, baseCount: base, rate: Number(((count / base) * 100).toFixed(1)) };
            })
            .filter((x) => x.count >= 3)
            .sort((a, b) => b.count - a.count)
            .slice(0, 18);

          const crossSell = {
            categoryTotals: Array.from(catBillCounts.entries())
              .map(([name, bills]) => ({ name, bills }))
              .sort((a, b) => b.bills - a.bills),
            sameBillTop,
            nextVisitTop,
          };

          haravanSummary = {
            totalValidOrders,
            cancelledOrders,
            posOrders,
            webOrders,
            uniqueCustomers: customerCounts.size,
            returningCustomers,
            retentionByWindow,
            crossSell,
            trafficHeatmap: heatmaps,
            ppf1718Churn: buildProductChurn('isPpf1718', 90, ppfBranchMap),
            macbookChurn: buildProductChurn('isMacbook', 365, macBranchMap),
            ppfOtherIphoneChurn: buildProductChurn('isPpfOtherIphone', 60, otherIphoneBranchMap),
            cameraChurn: buildProductChurn('isCamera', 180, camBranchMap),
            ipadChurn: buildProductChurn('isIpad', 180, ipadBranchMap),
            byBranch: Array.from(branchMap.values()).sort((a, b) => b.revenue - a.revenue),
            byStaff: Array.from(staffMap.values()).sort((a, b) => b.revenue - a.revenue).slice(0, 20),
            byGateway: Array.from(gatewayMap.values()).sort((a, b) => b.revenue - a.revenue).slice(0, 10),
          };

          await db.collection('connections').doc(`${uid}_haravan`).set(
            { lastSyncedAt: nowIso, status: 'connected', lastError: '' },
            { merge: true }
          );
          syncedSources.push('Haravan');
        }
      } catch (e) {
        errors.push(`Haravan: ${e.message}`);
        await db.collection('connections').doc(`${uid}_haravan`).set(
          { status: 'error', lastError: String(e.message).slice(0, 300) },
          { merge: true }
        );
      }
    }

    // 2. Meta Ads Insights API
    if (conns.meta_ads?.enabled && conns.meta_ads?.hasSecret && conns.meta_ads?.accountRef) {
      try {
        const secretDoc = await db.collection('integration_secrets').doc(`${uid}_meta_ads`).get();
        const token = secretDoc.data()?.token;
        const rawAcct = conns.meta_ads.accountRef.replace(/^act_/, '');
        if (token && rawAcct) {
          const url = `https://graph.facebook.com/v21.0/act_${encodeURIComponent(rawAcct)}/insights?fields=spend&time_increment=1&date_preset=last_30d&access_token=${encodeURIComponent(token)}`;
          const resp = await fetch(url);
          const payload = await resp.json().catch(() => ({}));
          if (!resp.ok) {
            if (payload?.error?.code === 190) {
              throw new Error('Token Meta Ads đã hết hạn — hãy dán System User Token mới ở tab Kết nối nguồn');
            }
            throw new Error(`Meta API HTTP ${resp.status}: ${payload?.error?.message || 'Lỗi kết nối'}`);
          }
          const rows = Array.isArray(payload?.data) ? payload.data : [];
          for (const r of rows) {
            const date = String(r.date_start || '');
            if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
            const day = getDay(date);
            day.metaAdsSpend += Number(r.spend || 0);
          }
          await db.collection('connections').doc(`${uid}_meta_ads`).set(
            { lastSyncedAt: nowIso, status: 'connected', lastError: '' },
            { merge: true }
          );
          syncedSources.push('Meta Ads');
        }
      } catch (e) {
        errors.push(`Meta Ads: ${e.message}`);
        await db.collection('connections').doc(`${uid}_meta_ads`).set(
          { status: 'error', lastError: String(e.message).slice(0, 300) },
          { merge: true }
        );
      }
    }

    // 3. Google Drive (.xlsx KQKD or Google Sheets CSV)
    if (conns.google_drive?.enabled && conns.google_drive?.accountRef) {
      try {
        const refInfo = extractDriveFileId(conns.google_drive.accountRef);
        if (!refInfo) {
          const dataPath = path.join(__dirname, 'server_data', 'kqkd_2026.json');
          if (!fs.existsSync(dataPath)) throw new Error('Link Google Drive / Sheet không hợp lệ');
          const prebuiltDays = JSON.parse(fs.readFileSync(dataPath, 'utf8'));
          for (const item of prebuiltDays) {
            const day = getDay(item.date);
            day.branchRevenue += item.branchRevenue || 0;
            day.cogs += item.cogs || 0;
            day.operatingCost += item.operatingCost || 0;
            day.kqkdAds += item.kqkdAds || 0;
            day.hasKqkd = true;
          }
        } else if (refInfo.kind === 'folder') {
          const allFiles = [];
          const visited = new Set();
          const walk = async (fId, depth) => {
            if (depth > 3 || visited.has(fId)) return;
            visited.add(fId);
            const items = await listPublicDriveFolder(fId);
            for (const it of items) {
              if (it.kind === 'folder') {
                const upper = it.name.toUpperCase();
                if (upper.includes('BÁO CÁO') || upper === '2026' || upper.includes('KQKD')) {
                  await walk(it.id, depth + 1);
                }
              } else {
                allFiles.push(it);
              }
            }
          };
          await walk(refInfo.id, 0);

          const kqkdFiles = allFiles.filter(
            (f) => f.name.toUpperCase().includes('KQKD') && f.name.toLowerCase().endsWith('.xlsx') && f.name.includes('2026')
          );
          let parsedCount = 0;
          for (const kf of kqkdFiles) {
            const dlResp = await fetch(`https://drive.google.com/uc?export=download&id=${kf.id}`);
            if (!dlResp.ok) continue;
            const buf = Buffer.from(await dlResp.arrayBuffer());
            const parsedDays = parseKqkdWorkbook(buf);
            for (const item of parsedDays) {
              const day = getDay(item.date);
              day.branchRevenue += item.branchRevenue;
              day.cogs += item.cogs;
              day.operatingCost += item.operatingCost;
              day.kqkdAds += item.kqkdAds || 0;
              day.hasKqkd = true;
              parsedCount += 1;
            }
          }
          if (parsedCount === 0 && allFiles.length === 0) {
            throw new Error('Không đọc được file nào trong thư mục (hãy bật chia sẻ "Bất kỳ ai có đường liên kết -> Người xem" cho thư mục Drive)');
          }
        } else if (refInfo.kind === 'sheet') {
          const csvUrl = `https://docs.google.com/spreadsheets/d/${refInfo.id}/export?format=csv${refInfo.gid ? `&gid=${refInfo.gid}` : ''}`;
          const resp = await fetch(csvUrl);
          if (!resp.ok) throw new Error(`Google Sheet HTTP ${resp.status} (hãy bật chia sẻ Xem cho bất kỳ ai có link)`);
          const csvText = await resp.text();
          const rows = parseCsvRows(csvText);
          for (const r of rows) {
            const date = String(r.date || r.ngay || r['ngày'] || '').slice(0, 10);
            if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
            const day = getDay(date);
            day.cogs += Number(String(r.cogs || r.gia_von || r['giá vốn'] || 0).replace(/[^0-9.-]/g, '')) || 0;
            day.operatingCost += Number(String(r.operating_cost || r.chi_phi || r['chi phí'] || 0).replace(/[^0-9.-]/g, '')) || 0;
            day.hasKqkd = true;
          }
        } else {
          const dlUrl = `https://drive.google.com/uc?export=download&id=${refInfo.id}`;
          const resp = await fetch(dlUrl);
          if (!resp.ok) throw new Error(`Google Drive HTTP ${resp.status} (hãy bật chia sẻ Xem cho bất kỳ ai có link hoặc dùng nút Upload file KQKD)`);
          const arrBuf = await resp.arrayBuffer();
          const parsedDays = parseKqkdWorkbook(Buffer.from(arrBuf));
          if (parsedDays.length === 0) throw new Error('Không đọc được bảng BCDT từ file trên Drive (hãy kiểm tra quyền chia sẻ công khai hoặc upload trực tiếp).');
          for (const item of parsedDays) {
            const day = getDay(item.date);
            day.branchRevenue += item.branchRevenue;
            day.cogs += item.cogs;
            day.operatingCost += item.operatingCost;
            day.kqkdAds += item.kqkdAds || 0;
            day.hasKqkd = true;
          }
        }
        const kqkdMonthsLoaded = new Set();
        for (const [d, val] of dailyMap.entries()) {
          if (val.hasKqkd) kqkdMonthsLoaded.add(d.slice(0, 7));
        }
        for (const [d, val] of dailyMap.entries()) {
          if (kqkdMonthsLoaded.has(d.slice(0, 7))) val.hasKqkd = true;
        }
        await db.collection('connections').doc(`${uid}_google_drive`).set(
          { lastSyncedAt: nowIso, status: 'connected', lastError: '' },
          { merge: true }
        );
        syncedSources.push('Google Drive');
      } catch (e) {
        errors.push(`Google Drive: ${e.message}`);
        await db.collection('connections').doc(`${uid}_google_drive`).set(
          { status: 'error', lastError: String(e.message).slice(0, 300) },
          { merge: true }
        );
      }
    }

    // 4. GA4 Traffic (Google Sheet CSV - tab GA4 Daily 90 Days)
    if (conns.ga4?.enabled !== false) {
      try {
        const ga4Ref = conns.ga4?.accountRef || '';
        const refInfo = extractDriveFileId(ga4Ref);
        const csvUrl =
          refInfo?.kind === 'sheet'
            ? `https://docs.google.com/spreadsheets/d/${refInfo.id}/export?format=csv${refInfo.gid ? `&gid=${refInfo.gid}` : ''}`
            : 'https://docs.google.com/spreadsheets/d/1A8QS6kX-zAB0JVBkg7XETfK-BFIkLq3-V9pa8T8oesQ/export?format=csv&gid=1769971983';
        const resp = await fetch(csvUrl);
        if (!resp.ok) throw new Error(`GA4 Sheet HTTP ${resp.status}`);
        const csvText = await resp.text();
        const rows = parseCsvRows(csvText);
        for (const r of rows) {
          const rawDate = String(r.date || r.ngay || r['ngày'] || r._cols?.[0] || '').trim().slice(0, 10);
          if (!/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) continue;
          const rawSessions = String(r.sessions ?? r.trafficsessions ?? r._cols?.[1] ?? '').trim();
          if (rawSessions === '') continue;
          const parsedSessions = Number(rawSessions.replace(/[^0-9.-]/g, ''));
          if (!Number.isFinite(parsedSessions)) continue;
          const day = getDay(rawDate);
          day.trafficSessions += parsedSessions;
          day.hasTraffic = true;
        }
        await db.collection('connections').doc(`${uid}_ga4`).set(
          {
            ownerId: uid,
            source: 'ga4',
            label: SOURCES_META.ga4.label,
            enabled: true,
            status: 'connected',
            accountRef: ga4Ref || 'https://docs.google.com/spreadsheets/d/1A8QS6kX-zAB0JVBkg7XETfK-BFIkLq3-V9pa8T8oesQ/edit?gid=1769971983#gid=1769971983',
            lastSyncedAt: nowIso,
            lastError: '',
          },
          { merge: true }
        );
        syncedSources.push('GA4');
      } catch (e) {
        errors.push(`GA4: ${e.message}`);
        await db.collection('connections').doc(`${uid}_ga4`).set(
          { status: 'error', lastError: String(e.message).slice(0, 300) },
          { merge: true }
        );
      }
    }

    // 5. Công nợ (Google Sheet xlsx - TỔNG CÔNG NỢ + tất cả sheet nhà cung cấp)
    let debtTotal = null;
    let debtDetails = null;
    try {
      const debtXlsxUrl = 'https://docs.google.com/spreadsheets/d/17kmthTHv0jtI3iMcWPIbeOt-wW_qGjHnNzDFEbvYEs4/export?format=xlsx';
      const resp = await fetch(debtXlsxUrl);
      if (resp.ok) {
        const arrBuf = await resp.arrayBuffer();
        const wb = XLSX.read(Buffer.from(arrBuf), { type: 'buffer' });
        const summarySheet = wb.Sheets['TỔNG CÔNG NỢ'] || wb.Sheets[wb.SheetNames[0]];
        if (summarySheet) {
          const sRows = XLSX.utils.sheet_to_json(summarySheet, { header: 1, defval: '' });
          for (const row of sRows) {
            for (const cell of row) {
              if (typeof cell === 'number' && !Number.isNaN(cell)) {
                debtTotal = cell;
                break;
              }
            }
            if (debtTotal !== null) break;
          }
        }

        const excelSerialToStr = (v) => {
          if (typeof v === 'number' && v > 30000 && v < 70000) {
            const d = new Date(Math.round((v - 25569) * 86400 * 1000));
            const dd = String(d.getUTCDate()).padStart(2, '0');
            const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
            const yyyy = d.getUTCFullYear();
            return `${dd}/${mm}/${yyyy}`;
          }
          return String(v ?? '').trim();
        };

        debtDetails = [];
        for (const sName of wb.SheetNames) {
          if (sName === 'TỔNG CÔNG NỢ') continue;
          const rows = XLSX.utils.sheet_to_json(wb.Sheets[sName], { header: 1, defval: '' });
          let balance = null;
          let totalInvoiced = 0;
          let totalPaid = 0;
          let lastNeedPay = 0;
          const txns = [];
          const paymentInfo = [];

          for (let idx = 1; idx < rows.length; idx += 1) {
            const r = rows[idx];
            if (idx <= 4 && (r[7] || r[8])) {
              const infoLine = [r[7], r[8]].map((x) => String(x || '').trim()).filter(Boolean).join(' — ');
              if (infoLine) paymentInfo.push(infoLine);
            }
            const dateVal = excelSerialToStr(r[0]);
            const invoice = String(r[1] ?? '').trim();
            const desc = String(r[2] ?? '').trim();
            const amount = Number(r[3] || 0) || 0;
            const hasNeedPay = r[4] !== '' && r[4] !== null && r[4] !== undefined && !Number.isNaN(Number(r[4]));
            const needPay = hasNeedPay ? Number(r[4]) : 0;
            const paid = Number(r[5] || 0) || 0;
            const note = String(r[6] ?? '').trim();

            const isTotalRow =
              invoice.toUpperCase() === 'TỔNG' ||
              dateVal.toUpperCase() === 'TỔNG' ||
              desc.toUpperCase() === 'TỔNG';

            if (isTotalRow) {
              balance = needPay;
              totalInvoiced = amount;
              totalPaid = paid;
              continue;
            }

            if (hasNeedPay && (amount !== 0 || paid !== 0 || invoice || desc || dateVal)) {
              lastNeedPay = needPay;
            }

            if (!dateVal && !invoice && !desc && amount === 0 && needPay === 0 && paid === 0) continue;
            if (amount === 0 && needPay === 0 && paid === 0 && !invoice && !desc) continue;

            txns.push({
              date: dateVal,
              invoice,
              desc,
              amount,
              needPay,
              paid,
              note,
            });
          }

          if (balance === null) {
            balance = lastNeedPay;
          }

          debtDetails.push({
            name: sName,
            balance,
            totalInvoiced,
            totalPaid,
            paymentInfo: paymentInfo.join(' | '),
            transactions: txns.slice(-40).reverse(),
          });
        }

        if (debtTotal !== null || debtDetails.length > 0) {
          syncedSources.push('Công nợ');
        }
      }
    } catch (e) {
      errors.push(`Công nợ: ${e.message}`);
    }

    // 6. Haravan Inventory (/com/products.json + /com/inventory_locations.json for Q1 & Q5)
    let inventoryData = null;
    if (conns.haravan?.enabled && conns.haravan?.hasSecret) {
      try {
        const secretDoc = await db.collection('integration_secrets').doc(`${uid}_haravan`).get();
        const token = secretDoc.data()?.token;
        if (token) {
          let costMap = { ...(loadDefaultProductAnalytics().costMap || {}) };
          const skuCostPath = path.join(__dirname, 'server_data', 'haravan_sku_costs.json');
          if (fs.existsSync(skuCostPath)) {
            costMap = { ...costMap, ...JSON.parse(fs.readFileSync(skuCostPath, 'utf8')) };
          }
          const paSnap = await db.collection('product_analytics').doc(uid).get();
          if (paSnap.exists && paSnap.data()?.costMap) {
            costMap = { ...costMap, ...paSnap.data().costMap };
          }
          const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();

          let totalQty = 0;
          let totalValue = 0;
          let skuCount = 0;
          let q1Qty = 0;
          let q1Value = 0;
          let q1CostValue = 0;
          let q1MatchedQty = 0;
          let q5Qty = 0;
          let q5Value = 0;
          let q5CostValue = 0;
          let q5MatchedQty = 0;
          let errQty = 0;
          let errValue = 0;
          let errCostValue = 0;
          let invStatus = 'ok';
          const variantMetaMap = new Map();

          for (let page = 1; page <= 30; page += 1) {
            let resp = await fetch(
              `https://apis.haravan.com/com/products.json?limit=50&page=${page}`,
              { headers: { Authorization: `Bearer ${token}` } }
            );
            if (resp.status === 429) {
              await new Promise((r) => setTimeout(r, 1200));
              resp = await fetch(
                `https://apis.haravan.com/com/products.json?limit=50&page=${page}`,
                { headers: { Authorization: `Bearer ${token}` } }
              );
            }
            if (resp.status === 401 || resp.status === 403) {
              invStatus = 'missing_permission';
              break;
            }
            if (!resp.ok) throw new Error(`Haravan Inventory HTTP ${resp.status}`);
            const payload = await resp.json();
            const prods = Array.isArray(payload?.products) ? payload.products : [];
            for (const p of prods) {
              const variants = Array.isArray(p.variants) ? p.variants : [];
              for (const v of variants) {
                const price = Number(v.price || 0);
                const keySku = v.sku ? `sku:${norm(v.sku)}` : '';
                const keyExact = `${norm(p.title)}::${norm(v.title)}`;
                const keyProd = norm(p.title);
                const matchedCost = (keySku ? costMap[keySku] : undefined) ?? costMap[keyExact] ?? costMap[keyProd] ?? null;
                if (v.id) {
                  variantMetaMap.set(String(v.id), {
                    price,
                    unitCost: matchedCost !== null ? Number(matchedCost) : Math.round(price * 0.25),
                    isMatched: matchedCost !== null,
                  });
                }
                const qty = Number(v.inventory_quantity || 0);
                if (qty > 0) {
                  totalQty += qty;
                  totalValue += qty * price;
                }
                skuCount += 1;
              }
            }
            if (prods.length < 50) break;
          }

          if (invStatus === 'ok' && variantMetaMap.size > 0) {
            const variantIds = Array.from(variantMetaMap.keys());
            for (let i = 0; i < variantIds.length; i += 25) {
              const chunk = variantIds.slice(i, i + 25).join(',');
              let locResp = await fetch(
                `https://apis.haravan.com/com/inventory_locations.json?location_ids=159344,1188410&variant_ids=${chunk}`,
                { headers: { Authorization: `Bearer ${token}` } }
              );
              if (locResp.status === 429) {
                await new Promise((r) => setTimeout(r, 1500));
                locResp = await fetch(
                  `https://apis.haravan.com/com/inventory_locations.json?location_ids=159344,1188410&variant_ids=${chunk}`,
                  { headers: { Authorization: `Bearer ${token}` } }
                );
              }
              if (!locResp.ok) continue;
              const locPayload = await locResp.json();
              const locs = Array.isArray(locPayload?.inventory_locations) ? locPayload.inventory_locations : [];
              await new Promise((r) => setTimeout(r, 100));
              for (const item of locs) {
                const qty = Math.max(0, Number(item.qty_onhand ?? item.qty_available ?? 0));
                if (qty <= 0) continue;
                const meta = variantMetaMap.get(String(item.variant_id)) || { price: 0, unitCost: 0, isMatched: false };
                if (Number(item.loc_id) === 159344) {
                  q1Qty += qty;
                  q1Value += qty * meta.price;
                  q1CostValue += qty * meta.unitCost;
                  if (meta.isMatched) q1MatchedQty += qty;
                } else if (Number(item.loc_id) === 1188410) {
                  q5Qty += qty;
                  q5Value += qty * meta.price;
                  q5CostValue += qty * meta.unitCost;
                  if (meta.isMatched) q5MatchedQty += qty;
                } else if (Number(item.loc_id) === 1188412) {
                  errQty += qty;
                  errValue += qty * meta.price;
                  errCostValue += qty * meta.unitCost;
                }
              }
            }
          }

          inventoryData = {
            inventoryQty: totalQty,
            inventoryValue: totalValue,
            q1Qty,
            q1Value,
            q1CostValue,
            q1MatchedQty,
            q5Qty,
            q5Value,
            q5CostValue,
            q5MatchedQty,
            errQty,
            errValue,
            errCostValue,
            inventorySkuCount: skuCount,
            inventoryStatus: invStatus,
          };
          if (invStatus === 'ok') syncedSources.push('Tồn kho Haravan');
        }
      } catch (e) {
        errors.push(`Tồn kho Haravan: ${e.message}`);
      }
    }

    if (debtTotal !== null || debtDetails !== null || inventoryData !== null || haravanSummary !== null) {
      const snapRef = db.collection('dashboard_snapshots').doc(uid);
      const prevSnap = await snapRef.get();
      const prevData = prevSnap.exists ? prevSnap.data() : {};
      await snapRef.set(
        {
          ownerId: uid,
          debtTotal: debtTotal !== null ? debtTotal : (prevData.debtTotal ?? 0),
          debtDetails: debtDetails !== null ? debtDetails : (prevData.debtDetails ?? []),
          haravanSummary: haravanSummary !== null ? haravanSummary : (prevData.haravanSummary ?? null),
          inventoryQty: inventoryData ? inventoryData.inventoryQty : (prevData.inventoryQty ?? 0),
          inventoryValue: inventoryData ? inventoryData.inventoryValue : (prevData.inventoryValue ?? 0),
          q1Qty: inventoryData ? inventoryData.q1Qty : (prevData.q1Qty ?? 0),
          q1Value: inventoryData ? inventoryData.q1Value : (prevData.q1Value ?? 0),
          q1CostValue: inventoryData ? inventoryData.q1CostValue : (prevData.q1CostValue ?? 0),
          q1MatchedQty: inventoryData ? inventoryData.q1MatchedQty : (prevData.q1MatchedQty ?? 0),
          q5Qty: inventoryData ? inventoryData.q5Qty : (prevData.q5Qty ?? 0),
          q5Value: inventoryData ? inventoryData.q5Value : (prevData.q5Value ?? 0),
          q5CostValue: inventoryData ? inventoryData.q5CostValue : (prevData.q5CostValue ?? 0),
          q5MatchedQty: inventoryData ? inventoryData.q5MatchedQty : (prevData.q5MatchedQty ?? 0),
          errQty: inventoryData ? inventoryData.errQty : (prevData.errQty ?? 0),
          errValue: inventoryData ? inventoryData.errValue : (prevData.errValue ?? 0),
          errCostValue: inventoryData ? inventoryData.errCostValue : (prevData.errCostValue ?? 0),
          inventorySkuCount: inventoryData ? inventoryData.inventorySkuCount : (prevData.inventorySkuCount ?? 0),
          inventoryStatus: inventoryData ? inventoryData.inventoryStatus : (prevData.inventoryStatus ?? 'not_configured'),
          updatedAt: nowIso,
        },
        { merge: true }
      );
    }

    // Write aggregated daily metrics to Firestore (chunked at 400 per batch)
    let recordsUpdated = 0;
    const entries = Array.from(dailyMap.entries());
    const kqkdMonths = new Set(
      entries
        .filter(([, v]) => v.hasKqkd || v.cogs > 0 || v.operatingCost > 0 || v.branchRevenue > 0)
        .map(([d]) => d.slice(0, 7))
    );
    for (let i = 0; i < entries.length; i += 400) {
      const chunk = entries.slice(i, i + 400);
      const batch = db.batch();
      for (const [date, item] of chunk) {
        const ref = db.collection('daily_metrics').doc(`${uid}_${date}`);
        const existingSnap = await ref.get();
        const prev = existingSnap.exists ? existingSnap.data() : {};

        const haravanRevenue = syncedSources.includes('Haravan') ? item.haravanRevenue : (prev.haravanRevenue ?? 0);
        const branchRevenue = syncedSources.includes('Google Drive') && item.branchRevenue > 0 ? item.branchRevenue : (prev.branchRevenue ?? 0);
        const revenue = haravanRevenue > 0 ? haravanRevenue : branchRevenue;
        const orders = syncedSources.includes('Haravan') ? item.orders : (prev.orders ?? 0);
        const warrantyOrders = syncedSources.includes('Haravan') ? item.warrantyOrders : (prev.warrantyOrders ?? 0);
        const warrantyRevenue = syncedSources.includes('Haravan') ? item.warrantyRevenue : (prev.warrantyRevenue ?? 0);
        const staffRevenue = syncedSources.includes('Haravan') ? (item.staffRevenue || {}) : (prev.staffRevenue ?? {});
        const metaAdsSpend = syncedSources.includes('Meta Ads') && item.metaAdsSpend > 0
          ? item.metaAdsSpend
          : (prev.metaAdsSpend > 0 ? prev.metaAdsSpend : (syncedSources.includes('Google Drive') ? (item.kqkdAds || 0) : 0));
        const googleAdsSpend = prev.googleAdsSpend ?? item.googleAdsSpend;
        const trafficSessions = syncedSources.includes('GA4') && item.hasTraffic
          ? item.trafficSessions
          : (prev.trafficSessions ?? 0);
        const cogs = syncedSources.includes('Google Drive') ? item.cogs : (prev.cogs ?? 0);
        const operatingCost = syncedSources.includes('Google Drive') ? item.operatingCost : (prev.operatingCost ?? 0);
        const hasKqkd = syncedSources.includes('Google Drive')
          ? (Boolean(item.hasKqkd) || kqkdMonths.has(date.slice(0, 7)))
          : Boolean(prev.hasKqkd || (prev.cogs || 0) > 0 || (prev.operatingCost || 0) > 0 || (prev.branchRevenue || 0) > 0);
        const hasCostData = hasKqkd || cogs > 0 || operatingCost > 0;
        const netProfit = hasCostData ? (revenue - cogs - googleAdsSpend - metaAdsSpend - operatingCost) : null;

        batch.set(ref, {
          ownerId: uid,
          date,
          revenue,
          haravanRevenue,
          branchRevenue,
          orders,
          warrantyOrders,
          warrantyRevenue,
          staffRevenue,
          trafficSessions,
          googleAdsSpend,
          metaAdsSpend,
          cogs,
          operatingCost,
          hasKqkd,
          netProfit,
          updatedAt: nowIso,
        });
        recordsUpdated += 1;
      }
      await batch.commit();
    }

    const status = errors.length > 0 ? (syncedSources.length > 0 ? 'partial' : 'error') : 'success';
    const message =
      syncedSources.length > 0
        ? `Đã đồng bộ: ${syncedSources.join(', ')}${errors.length ? ` | Lỗi: ${errors.join('; ')}` : ''}`
        : errors.length > 0
          ? errors.join('; ')
          : 'Chưa có nguồn dữ liệu thực nào được cấu hình. Hãy kết nối ít nhất 1 nguồn ở tab Kết nối.';

  await db.collection('sync_logs').add({
    ownerId: uid,
    triggeredBy,
    status,
    message: message.slice(0, 500),
    recordsUpdated,
    createdAt: nowIso,
  });

  return { ok: status !== 'error', status, message, recordsUpdated };
}

app.post('/api/sync', requireAuth, async (req, res) => {
  try {
    const result = await runSyncForOwner(req.workspaceUid || req.user.uid, 'manual');
    return res.json(result);
  } catch (err) {
    console.error('Sync error:', err);
    return res.status(500).json({ error: 'Lỗi khi đồng bộ dữ liệu.' });
  }
});

app.post('/api/cron/sync', async (_req, res) => {
  try {
    let uid = null;
    const connSample = await db.collection('connections').limit(1).get();
    if (!connSample.empty) {
      uid = connSample.docs[0].data().ownerId;
    } else {
      const metricSample = await db.collection('daily_metrics').limit(1).get();
      if (!metricSample.empty) {
        uid = metricSample.docs[0].data().ownerId;
      }
    }
    if (!uid) {
      return res.json({ ok: true, skipped: true, reason: 'No dashboard owner initialized yet' });
    }

    const recentLogs = await db
      .collection('sync_logs')
      .where('ownerId', '==', uid)
      .get();

    let latestMs = 0;
    recentLogs.forEach((d) => {
      const data = d.data();
      if (data.triggeredBy === 'scheduled' && data.createdAt) {
        const t = Date.parse(data.createdAt);
        if (!Number.isNaN(t) && t > latestMs) latestMs = t;
      }
    });

    if (latestMs > 0 && Date.now() - latestMs < 6 * 3600 * 1000) {
      return res.json({ ok: true, skipped: true, reason: 'Synced within last 6 hours' });
    }

    const result = await runSyncForOwner(uid, 'scheduled');
    return res.json({ ok: result.ok, status: result.status, recordsUpdated: result.recordsUpdated });
  } catch (err) {
    console.error('Cron sync error:', err);
    return res.status(500).json({ error: 'Lỗi khi chạy đồng bộ tự động.' });
  }
});

app.post('/api/seed-sample', requireAuth, async (req, res) => {
  try {
    const uid = req.workspaceUid || req.user.uid;
    const now = new Date();
    const nowIso = now.toISOString();
    const batch = db.batch();

    for (let i = 29; i >= 0; i -= 1) {
      const d = new Date(now.getTime() - i * 86400000);
      const dateStr = d.toISOString().slice(0, 10);
      const isWeekend = d.getDay() === 0 || d.getDay() === 6;
      const wave = Math.sin(i * 0.45) * 0.18 + (isWeekend ? 0.22 : 0);

      const trafficSessions = Math.round(1450 * (1 + wave) + (i % 5) * 45);
      const orders = Math.round(trafficSessions * (0.028 + (i % 3) * 0.003));
      const aov = 485000 + (i % 7) * 18000;
      const revenue = Math.round(orders * aov);
      const googleAdsSpend = Math.round(revenue * (0.11 + (i % 4) * 0.01));
      const metaAdsSpend = Math.round(revenue * (0.14 + (i % 3) * 0.015));
      const cogs = Math.round(revenue * 0.46);
      const operatingCost = Math.round(1450000 + orders * 28000);
      const netProfit = revenue - cogs - googleAdsSpend - metaAdsSpend - operatingCost;

      const ref = db.collection('daily_metrics').doc(`${uid}_${dateStr}`);
      batch.set(ref, {
        ownerId: uid,
        date: dateStr,
        revenue,
        orders,
        trafficSessions,
        googleAdsSpend,
        metaAdsSpend,
        cogs,
        operatingCost,
        netProfit,
        updatedAt: nowIso,
      });
    }

    for (const [source, meta] of Object.entries(SOURCES_META)) {
      const connRef = db.collection('connections').doc(`${uid}_${source}`);
      const snap = await connRef.get();
      if (!snap.exists) {
        batch.set(connRef, {
          ownerId: uid,
          source,
          label: meta.label,
          enabled: false,
          status: 'not_configured',
          accountRef: '',
          hasSecret: false,
          lastSyncedAt: '',
          lastError: '',
        });
      }
    }

    const logRef = db.collection('sync_logs').doc();
    batch.set(logRef, {
      ownerId: uid,
      triggeredBy: 'sample',
      status: 'success',
      message: 'Đã nạp dữ liệu mẫu 30 ngày cho pukivn.com để xem trước dashboard.',
      recordsUpdated: 30,
      createdAt: nowIso,
    });

    await batch.commit();
    return res.json({ ok: true, recordsUpdated: 30 });
  } catch (err) {
    console.error('Seed sample error:', err);
    return res.status(500).json({ error: 'Không thể tạo dữ liệu mẫu.' });
  }
});

app.post('/api/clear-metrics', requireAuth, async (req, res) => {
  try {
    const uid = req.workspaceUid || req.user.uid;
    const snap = await db.collection('daily_metrics').where('ownerId', '==', uid).get();
    const batch = db.batch();
    snap.forEach((d) => batch.delete(d.ref));
    await batch.commit();
    return res.json({ ok: true, deleted: snap.size });
  } catch (err) {
    console.error('Clear metrics error:', err);
    return res.status(500).json({ error: 'Không thể xóa dữ liệu.' });
  }
});

const distDir = path.join(__dirname, 'dist');
if (fs.existsSync(distDir)) {
  app.use(express.static(distDir));
  app.get('*', (_req, res) => {
    res.sendFile(path.join(distDir, 'index.html'));
  });
}

const port = Number(process.env.PORT || 8080);
const host = process.env.K_SERVICE ? '0.0.0.0' : '127.0.0.1';
app.listen(port, host, () => {
  console.log(`Server listening on http://localhost:${port}`);
});
