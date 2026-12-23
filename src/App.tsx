import React, { useEffect, useMemo, useState } from 'react';
import {
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  type User,
} from 'firebase/auth';
import {
  collection,
  onSnapshot,
  query,
  where,
} from 'firebase/firestore';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Legend,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {
  Activity,
  AlertCircle,
  CheckCircle2,
  Database,
  DollarSign,
  ExternalLink,
  FileSpreadsheet,
  Globe,
  Link2,
  LogOut,
  RefreshCw,
  ShoppingBag,
  Sparkles,
  Trash2,
  TrendingUp,
} from 'lucide-react';
import { auth, db, googleProvider, handleFirestoreError, OperationType } from './firebase';

interface DailyMetric {
  id: string;
  ownerId: string;
  date: string;
  revenue: number;
  branchRevenue?: number;
  orders: number;
  warrantyOrders?: number;
  warrantyRevenue?: number;
  staffRevenue?: Record<string, number>;
  trafficSessions: number;
  googleAdsSpend: number;
  metaAdsSpend: number;
  cogs: number;
  operatingCost: number;
  hasKqkd?: boolean;
  netProfit: number;
  updatedAt?: string;
}

interface ConnectionConfig {
  id: string;
  ownerId: string;
  source: 'haravan' | 'meta_ads' | 'google_ads' | 'ga4' | 'google_drive';
  label: string;
  enabled: boolean;
  status: 'connected' | 'not_configured' | 'error';
  accountRef: string;
  hasSecret: boolean;
  lastSyncedAt?: string;
  lastError?: string;
}

interface SyncLog {
  id: string;
  ownerId: string;
  triggeredBy: string;
  status: string;
  message: string;
  recordsUpdated: number;
  createdAt: string;
}

const SOURCE_DEFINITIONS: Array<{
  source: ConnectionConfig['source'];
  title: string;
  description: string;
  accountLabel: string;
  accountPlaceholder: string;
  needsToken: boolean;
  tokenLabel?: string;
  tokenPlaceholder?: string;
  guide: string;
}> = [
  {
    source: 'haravan',
    title: 'Haravan Website',
    description: 'Đồng bộ đơn hàng, doanh thu và giá trị trung bình đơn từ pukivn.com.',
    accountLabel: 'Tên miền cửa hàng',
    accountPlaceholder: 'pukivn.com',
    needsToken: true,
    tokenLabel: 'Haravan Private App Token',
    tokenPlaceholder: 'Dán Bearer Token từ Haravan Admin...',
    guide: 'Vào Haravan Admin -> Cấu hình -> Ứng dụng riêng -> Tạo Private App có quyền Đọc Đơn hàng (read_orders).',
  },
  {
    source: 'meta_ads',
    title: 'Meta Ads (Facebook / Instagram)',
    description: 'Đồng bộ chi phí quảng cáo Meta theo từng ngày.',
    accountLabel: 'Ad Account ID',
    accountPlaceholder: 'Ví dụ: 123456789012345',
    needsToken: true,
    tokenLabel: 'Meta Marketing Access Token',
    tokenPlaceholder: 'Dán System User Token từ Business Manager...',
    guide: 'Vào Meta Business Settings -> System Users -> Tạo token có quyền ads_read.',
  },
  {
    source: 'google_ads',
    title: 'Google Ads',
    description: 'Theo dõi chi phí chiến dịch Google Search / Shopping / PMax.',
    accountLabel: 'Google Ads Customer ID',
    accountPlaceholder: 'Ví dụ: 123-456-7890',
    needsToken: true,
    tokenLabel: 'Developer / Refresh Token',
    tokenPlaceholder: 'Dán Google Ads API Token hoặc để trống nếu nhập qua Sheet...',
    guide: 'Có thể đồng bộ trực tiếp qua Google Ads API hoặc xuất báo cáo ngày sang Google Sheet tài chính.',
  },
  {
    source: 'ga4',
    title: 'Google Analytics 4 (Traffic Web)',
    description: 'Đọc số phiên truy cập (sessions) theo ngày từ tab GA4 Daily 90 Days trên Google Sheet.',
    accountLabel: 'Link Google Sheet GA4 (để trống sẽ dùng Sheet mặc định)',
    accountPlaceholder: 'https://docs.google.com/spreadsheets/d/1A8QS6kX-zAB0JVBkg7XETfK-BFIkLq3-V9pa8T8oesQ/edit?gid=1769971983#gid=1769971983',
    needsToken: false,
    guide: 'Đã kết nối sẵn tới tab GA4 Daily 90 Days (cột date, sessions, totalUsers). Bấm "Đồng bộ ngay" để kéo dữ liệu Traffic về.',
  },
  {
    source: 'google_drive',
    title: 'Dữ liệu Tài chính (Google Drive / Sheets)',
    description: 'Đọc bảng giá vốn (COGS) & chi phí vận hành hằng ngày từ Google Sheets.',
    accountLabel: 'Link Google Sheet',
    accountPlaceholder: 'https://docs.google.com/spreadsheets/d/...',
    needsToken: false,
    guide: 'Tạo Google Sheet có các cột: date (YYYY-MM-DD), cogs, operating_cost rồi bật chia sẻ "Bất kỳ ai có đường liên kết đều xem được".',
  },
];

const formatVND = (val: number) =>
  new Intl.NumberFormat('vi-VN', {
    style: 'currency',
    currency: 'VND',
    maximumFractionDigits: 0,
  }).format(val || 0);

const formatCompactVND = (val: number) => {
  if (Math.abs(val) >= 1_000_000_000) return `${(val / 1_000_000_000).toFixed(1)} tỷ`;
  if (Math.abs(val) >= 1_000_000) return `${(val / 1_000_000).toFixed(1)} tr`;
  if (Math.abs(val) >= 1_000) return `${(val / 1_000).toFixed(0)} k`;
  return String(Math.round(val));
};

export default function App() {
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [authError, setAuthError] = useState('');
  const [isEmbedded, setIsEmbedded] = useState(false);

  const [activeTab, setActiveTab] = useState<'overview' | 'costs' | 'churn' | 'debt' | 'products' | 'connections'>('overview');
  const [rangeDays, setRangeDays] = useState<7 | 14 | 30 | 90 | 365>(30);
  const [staffRangeDays, setStaffRangeDays] = useState<7 | 30 | 90>(7);
  const [heatmapBranch, setHeatmapBranch] = useState<'all' | 'q1' | 'q5'>('all');
  const [heatmapRange, setHeatmapRange] = useState<'30d' | '90d' | '2026'>('2026');
  const [selectedSupplier, setSelectedSupplier] = useState<string | null>(null);
  const [productView, setProductView] = useState<'top_rev' | 'top_profit' | 'deep_discount'>('top_rev');

  const [metrics, setMetrics] = useState<DailyMetric[]>([]);
  const [connections, setConnections] = useState<Record<string, ConnectionConfig>>({});
  const [syncLogs, setSyncLogs] = useState<SyncLog[]>([]);
  const [productAnalytics, setProductAnalytics] = useState<{
    products: Array<{
      name: string;
      variant: string;
      qty: number;
      gross: number;
      discount: number;
      net: number;
      cogs: number;
      profit: number;
      margin: number;
      unitCost: number;
      discountRate: number;
    }>;
    months: Array<{
      period: string;
      orders: number;
      gross: number;
      discount: number;
      net: number;
      invoiced: number;
      collected: number;
      uncollected: number;
      returned: number;
      cogs: number;
      profit: number;
      margin: number;
      discountRate: number;
    }>;
    sourceLabel: string;
  }>({ products: [], months: [], sourceLabel: '' });
  const [snapshot, setSnapshot] = useState<{
    debtTotal?: number;
    debtDetails?: Array<{
      name: string;
      balance: number;
      totalInvoiced: number;
      totalPaid: number;
      paymentInfo?: string;
      transactions: Array<{
        date: string;
        invoice: string;
        desc: string;
        amount: number;
        needPay: number;
        paid: number;
        note: string;
      }>;
    }>;
    haravanSummary?: {
      totalValidOrders: number;
      cancelledOrders: number;
      posOrders: number;
      webOrders: number;
      uniqueCustomers: number;
      returningCustomers: number;
      byBranch: Array<{ name: string; orders: number; revenue: number; warrantyOrders: number }>;
      byStaff: Array<{ name: string; orders: number; revenue: number; warrantyOrders: number }>;
      byGateway: Array<{ name: string; orders: number; revenue: number }>;
    } | null;
    inventoryQty?: number;
    inventoryValue?: number;
    q1Qty?: number;
    q1Value?: number;
    q1CostValue?: number;
    q1MatchedQty?: number;
    q5Qty?: number;
    q5Value?: number;
    q5CostValue?: number;
    q5MatchedQty?: number;
    inventorySkuCount?: number;
    inventoryStatus?: string;
    updatedAt?: string;
  } | null>(null);
  const [cogsPct, setCogsPct] = useState<number>(25);

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const [formState, setFormState] = useState<Record<string, { accountRef: string; token: string; enabled: boolean }>>({});

  useEffect(() => {
    const standaloneUrl = new URL(window.location.href);
    if (standaloneUrl.hostname === '127.0.0.1') {
      standaloneUrl.hostname = 'localhost';
      window.location.replace(standaloneUrl.toString());
      return;
    }
    setIsEmbedded(window.self !== window.top);
  }, []);

  useEffect(() => {
    let unsubMetrics: (() => void) | null = null;
    let unsubConns: (() => void) | null = null;
    let unsubLogs: (() => void) | null = null;
    let unsubSnap: (() => void) | null = null;

    const unsubAuth = onAuthStateChanged(auth, async (currentUser) => {
      unsubMetrics?.();
      unsubConns?.();
      unsubLogs?.();
      unsubSnap?.();
      unsubMetrics = null;
      unsubConns = null;
      unsubLogs = null;
      unsubSnap = null;

      setUser(currentUser);
      setAuthReady(true);

      if (!currentUser) {
        setMetrics([]);
        setConnections({});
        setSyncLogs([]);
        setSnapshot(null);
        return;
      }

      let uid = currentUser.uid;
      try {
        const token = await currentUser.getIdToken();
        const wsResp = await fetch('/api/workspace', {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (wsResp.ok) {
          const wsData = await wsResp.json();
          if (wsData?.workspaceOwnerId) uid = wsData.workspaceOwnerId;
        }
        fetch('/api/product-analytics', {
          headers: { Authorization: `Bearer ${token}` },
        })
          .then((r) => r.json())
          .then((d) => {
            if (d && Array.isArray(d.products)) {
              setProductAnalytics({
                products: d.products || [],
                months: d.months || [],
                sourceLabel: d.sourceLabel || '',
              });
            }
          })
          .catch(() => {});
      } catch {
        // fallback to currentUser.uid
      }

      unsubMetrics = onSnapshot(
        query(collection(db, 'daily_metrics'), where('ownerId', '==', uid)),
        (snap) => {
          const rows: DailyMetric[] = [];
          snap.forEach((d) => rows.push({ id: d.id, ...(d.data() as Omit<DailyMetric, 'id'>) }));
          rows.sort((a, b) => a.date.localeCompare(b.date));
          setMetrics(rows);
        },
        (err) => handleFirestoreError(err, OperationType.LIST, 'daily_metrics')
      );

      unsubSnap = onSnapshot(
        query(collection(db, 'dashboard_snapshots'), where('ownerId', '==', uid)),
        (snap) => {
          if (!snap.empty) {
            setSnapshot(snap.docs[0].data() as typeof snapshot);
          } else {
            setSnapshot(null);
          }
        },
        (err) => handleFirestoreError(err, OperationType.LIST, 'dashboard_snapshots')
      );

      unsubConns = onSnapshot(
        query(collection(db, 'connections'), where('ownerId', '==', uid)),
        (snap) => {
          const map: Record<string, ConnectionConfig> = {};
          snap.forEach((d) => {
            const data = { id: d.id, ...(d.data() as Omit<ConnectionConfig, 'id'>) };
            map[data.source] = data;
          });
          setConnections(map);
          setFormState((prev) => {
            const next = { ...prev };
            for (const def of SOURCE_DEFINITIONS) {
              const c = map[def.source];
              if (!next[def.source]) {
                next[def.source] = {
                  accountRef: c?.accountRef || '',
                  token: '',
                  enabled: c?.enabled ?? true,
                };
              }
            }
            return next;
          });
        },
        (err) => handleFirestoreError(err, OperationType.LIST, 'connections')
      );

      unsubLogs = onSnapshot(
        query(collection(db, 'sync_logs'), where('ownerId', '==', uid)),
        (snap) => {
          const rows: SyncLog[] = [];
          snap.forEach((d) => rows.push({ id: d.id, ...(d.data() as Omit<SyncLog, 'id'>) }));
          rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
          setSyncLogs(rows.slice(0, 15));
        },
        (err) => handleFirestoreError(err, OperationType.LIST, 'sync_logs')
      );
    });

    return () => {
      unsubAuth();
      unsubMetrics?.();
      unsubConns?.();
      unsubLogs?.();
      unsubSnap?.();
    };
  }, []);

  const handleSignIn = async () => {
    setAuthError('');
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (err: unknown) {
      const code = (err as { code?: string })?.code || '';
      if (
        code === 'auth/popup-blocked' ||
        code === 'auth/popup-closed-by-user' ||
        code === 'auth/cancelled-popup-request' ||
        code === 'auth/unauthorized-domain'
      ) {
        setAuthError('Cửa sổ đăng nhập bị chặn trong khung xem trước. Hãy mở bằng tab trình duyệt mới để đăng nhập.');
      } else {
        setAuthError(err instanceof Error ? err.message : 'Đăng nhập thất bại.');
      }
    }
  };

  const callApi = async (path: string, method: 'POST' | 'DELETE' = 'POST', body?: unknown) => {
    if (!auth.currentUser) throw new Error('Chưa đăng nhập.');
    const token = await auth.currentUser.getIdToken();
    const res = await fetch(path, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Lỗi HTTP ${res.status}`);
    }
    return data;
  };

  const handleSeedSample = async () => {
    setBusyAction('seed');
    setBanner(null);
    try {
      await callApi('/api/seed-sample', 'POST');
      setBanner({ type: 'success', text: 'Đã nạp dữ liệu mẫu 30 ngày cho pukivn.com!' });
    } catch (e) {
      setBanner({ type: 'error', text: e instanceof Error ? e.message : 'Lỗi tạo dữ liệu mẫu.' });
    } finally {
      setBusyAction(null);
    }
  };

  const handleClearMetrics = async () => {
    setBusyAction('clear');
    setBanner(null);
    try {
      await callApi('/api/clear-metrics', 'POST');
      setBanner({ type: 'success', text: 'Đã xóa toàn bộ số liệu hiện tại.' });
    } catch (e) {
      setBanner({ type: 'error', text: e instanceof Error ? e.message : 'Lỗi xóa dữ liệu.' });
    } finally {
      setBusyAction(null);
    }
  };

  const handleSyncNow = async () => {
    setBusyAction('sync');
    setBanner(null);
    try {
      const result = await callApi('/api/sync', 'POST');
      setBanner({
        type: result.status === 'error' ? 'error' : 'success',
        text: result.message || 'Đã đồng bộ dữ liệu.',
      });
    } catch (e) {
      setBanner({ type: 'error', text: e instanceof Error ? e.message : 'Lỗi đồng bộ.' });
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveConnection = async (source: ConnectionConfig['source']) => {
    setBusyAction(`save_${source}`);
    setBanner(null);
    try {
      const f = formState[source] || { accountRef: '', token: '', enabled: true };
      await callApi('/api/connections', 'POST', {
        source,
        accountRef: f.accountRef,
        token: f.token,
        enabled: f.enabled,
      });
      setFormState((prev) => ({
        ...prev,
        [source]: { ...prev[source], token: '' },
      }));
      setBanner({ type: 'success', text: `Đã lưu cấu hình kết nối cho ${source}.` });
    } catch (e) {
      setBanner({ type: 'error', text: e instanceof Error ? e.message : 'Lỗi lưu kết nối.' });
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeleteConnection = async (source: ConnectionConfig['source']) => {
    setBusyAction(`del_${source}`);
    setBanner(null);
    try {
      await callApi(`/api/connections/${source}`, 'DELETE');
      setFormState((prev) => ({
        ...prev,
        [source]: { accountRef: '', token: '', enabled: false },
      }));
      setBanner({ type: 'success', text: `Đã ngắt kết nối ${source}.` });
    } catch (e) {
      setBanner({ type: 'error', text: e instanceof Error ? e.message : 'Lỗi ngắt kết nối.' });
    } finally {
      setBusyAction(null);
    }
  };

  const filteredMetrics = useMemo(() => {
    if (metrics.length === 0) return [];
    if (rangeDays === 365) {
      return metrics.filter((m) => m.date >= '2026-01-01');
    }
    const latest = metrics[metrics.length - 1]?.date;
    if (!latest) return metrics;
    const cutoff = new Date(new Date(`${latest}T00:00:00Z`).getTime() - (rangeDays - 1) * 86400000)
      .toISOString()
      .slice(0, 10);
    return metrics.filter((m) => m.date >= cutoff);
  }, [metrics, rangeDays]);

  const kqkdMonths = useMemo(
    () =>
      new Set(
        metrics
          .filter((m) => m.hasKqkd || (m.branchRevenue || 0) > 0 || (m.cogs || 0) > 0 || (m.operatingCost || 0) > 0)
          .map((m) => m.date.slice(0, 7))
      ),
    [metrics]
  );

  const summary = useMemo(() => {
    const totals = filteredMetrics.reduce(
      (acc, m) => {
        const hasCost = Boolean(m.hasKqkd) || kqkdMonths.has(m.date.slice(0, 7)) || (m.cogs || 0) > 0 || (m.operatingCost || 0) > 0;
        const dayProfit = hasCost
          ? (m.revenue || 0) - (m.cogs || 0) - (m.operatingCost || 0) - (m.googleAdsSpend || 0) - (m.metaAdsSpend || 0)
          : 0;
        acc.revenue += m.revenue || 0;
        acc.orders += m.orders || 0;
        acc.warrantyOrders += m.warrantyOrders || 0;
        acc.warrantyRevenue += m.warrantyRevenue || 0;
        acc.traffic += m.trafficSessions || 0;
        acc.googleAds += m.googleAdsSpend || 0;
        acc.metaAds += m.metaAdsSpend || 0;
        acc.cogs += m.cogs || 0;
        acc.operating += m.operatingCost || 0;
        if (hasCost) {
          acc.netProfit += dayProfit;
          acc.profitRevenueBase += m.revenue || 0;
          acc.daysWithCost += 1;
        }
        return acc;
      },
      {
        revenue: 0,
        orders: 0,
        warrantyOrders: 0,
        warrantyRevenue: 0,
        traffic: 0,
        googleAds: 0,
        metaAds: 0,
        cogs: 0,
        operating: 0,
        netProfit: 0,
        profitRevenueBase: 0,
        daysWithCost: 0,
      }
    );
    const totalAds = totals.googleAds + totals.metaAds;
    const roas = totalAds > 0 ? totals.revenue / totalAds : 0;
    const cr = totals.traffic > 0 ? (totals.orders / totals.traffic) * 100 : 0;
    const nonWarrantyOrders = Math.max(0, totals.orders - totals.warrantyOrders);
    const nonWarrantyRevenue = Math.max(0, totals.revenue - totals.warrantyRevenue);
    const aov = nonWarrantyOrders > 0 ? nonWarrantyRevenue / nonWarrantyOrders : 0;
    const margin = totals.profitRevenueBase > 0 ? (totals.netProfit / totals.profitRevenueBase) * 100 : 0;
    const warrantyRate = totals.orders > 0 ? (totals.warrantyOrders / totals.orders) * 100 : 0;
    return { ...totals, totalAds, roas, cr, aov, margin, warrantyRate };
  }, [filteredMetrics, kqkdMonths]);

  const costBreakdown = useMemo(
    () => [
      { name: 'Giá vốn (COGS)', value: summary.cogs, color: '#6366f1' },
      { name: 'Meta Ads', value: summary.metaAds, color: '#ec4899' },
      { name: 'Google Ads', value: summary.googleAds, color: '#f59e0b' },
      { name: 'Vận hành (Drive)', value: summary.operating, color: '#64748b' },
    ].filter((x) => x.value > 0),
    [summary]
  );

  const staffRanking = useMemo(() => {
    const latest = metrics[metrics.length - 1]?.date;
    const cutoff = latest
      ? new Date(new Date(`${latest}T00:00:00Z`).getTime() - (staffRangeDays - 1) * 86400000)
          .toISOString()
          .slice(0, 10)
      : '';
    const slice = cutoff ? metrics.filter((m) => m.date >= cutoff) : metrics;
    const totals: Record<string, number> = {};
    for (const m of slice) {
      if (!m.staffRevenue) continue;
      const isNovOrLater = m.date >= '2026-11-01';
      for (const [name, rev] of Object.entries(m.staffRevenue)) {
        const lower = name.trim().toLowerCase();
        const multiplier = isNovOrLater && (lower === 'nghĩa' || lower === 'thêm') ? 1.2 : 1;
        totals[name] = (totals[name] || 0) + Math.round((Number(rev) || 0) * multiplier);
      }
    }
    return Object.entries(totals)
      .map(([name, revenue]) => ({ name, revenue }))
      .filter((x) => x.revenue > 0)
      .sort((a, b) => b.revenue - a.revenue);
  }, [metrics, staffRangeDays]);

  if (!authReady) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50">
        <div className="text-sm font-medium text-slate-500">Đang tải PukiVN Command Center...</div>
      </div>
    );
  }

  if (!user) {
    return (
      <div className="min-h-screen bg-gradient-to-br from-slate-900 via-slate-800 to-indigo-950 flex items-center justify-center p-6">
        <div className="max-w-lg w-full bg-white rounded-2xl shadow-2xl p-8 border border-slate-100">
          <div className="flex items-center gap-3 mb-6">
            <div className="w-11 h-11 rounded-xl bg-indigo-600 text-white flex items-center justify-center font-bold text-lg">
              P
            </div>
            <div>
              <h1 className="text-xl font-bold text-slate-900">PukiVN.com Data Hub</h1>
              <p className="text-sm text-slate-500">Trung tâm theo dõi Doanh thu, Traffic, Ads & Tài chính</p>
            </div>
          </div>

          <div className="space-y-3 mb-6 text-sm text-slate-600 bg-slate-50 p-4 rounded-xl border border-slate-200">
            <div className="flex items-center gap-2.5">
              <ShoppingBag className="w-4 h-4 text-indigo-600 shrink-0" />
              <span>Gom đơn hàng & doanh thu tự động từ <strong>Haravan</strong></span>
            </div>
            <div className="flex items-center gap-2.5">
              <TrendingUp className="w-4 h-4 text-emerald-600 shrink-0" />
              <span>Theo dõi chi phí & hiệu quả <strong>Google Ads, Meta Ads & Traffic Web</strong></span>
            </div>
            <div className="flex items-center gap-2.5">
              <FileSpreadsheet className="w-4 h-4 text-amber-600 shrink-0" />
              <span>Ghép bảng giá vốn & chi phí từ <strong>Google Drive</strong> để tính <strong>Lợi nhuận ròng</strong></span>
            </div>
          </div>

          {authError && (
            <div className="mb-4 p-3 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 text-xs flex items-start gap-2">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <div>{authError}</div>
            </div>
          )}

          <button
            onClick={handleSignIn}
            className="w-full py-3 px-4 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-semibold text-sm transition flex items-center justify-center gap-2 shadow-sm cursor-pointer"
          >
            Đăng nhập bằng Google để mở Dashboard
          </button>

          {(isEmbedded || authError) && (
            <a
              href={window.location.href}
              target="_blank"
              rel="noopener noreferrer"
              className="mt-3 w-full py-2.5 px-4 rounded-xl border border-slate-200 hover:bg-slate-50 text-slate-700 font-medium text-xs transition flex items-center justify-center gap-1.5"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              Open in Browser to Sign In
            </a>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      {/* Header */}
      <header className="bg-white border-b border-slate-200 sticky top-0 z-20">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-lg bg-indigo-600 text-white flex items-center justify-center font-bold">
              P
            </div>
            <div>
              <div className="font-bold text-slate-900 leading-tight">PukiVN.com</div>
              <div className="text-xs text-slate-500">Trung tâm Dữ liệu Kinh doanh</div>
            </div>
          </div>

          <div className="flex items-center gap-2 bg-slate-100 p-1 rounded-lg">
            <button
              onClick={() => setActiveTab('overview')}
              className={`px-3 py-1.5 rounded-md text-xs font-semibold transition cursor-pointer ${
                activeTab === 'overview' ? 'bg-white text-indigo-600 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Tổng quan số liệu
            </button>
            <button
              onClick={() => setActiveTab('costs')}
              className={`px-3 py-1.5 rounded-md text-xs font-semibold transition cursor-pointer flex items-center gap-1.5 ${
                activeTab === 'costs' ? 'bg-white text-amber-600 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Activity className="w-3.5 h-3.5" />
              Giá vốn &amp; Vận hành
            </button>
            <button
              onClick={() => setActiveTab('churn')}
              className={`px-3 py-1.5 rounded-md text-xs font-semibold transition cursor-pointer flex items-center gap-1.5 ${
                activeTab === 'churn' ? 'bg-white text-rose-600 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <TrendingUp className="w-3.5 h-3.5" />
              Tỷ lệ rời bỏ
            </button>
            <button
              onClick={() => setActiveTab('debt')}
              className={`px-3 py-1.5 rounded-md text-xs font-semibold transition cursor-pointer flex items-center gap-1.5 ${
                activeTab === 'debt' ? 'bg-white text-rose-600 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <FileSpreadsheet className="w-3.5 h-3.5" />
              Công nợ &amp; Tồn kho
            </button>
            <button
              onClick={() => setActiveTab('products')}
              className={`px-3 py-1.5 rounded-md text-xs font-semibold transition cursor-pointer flex items-center gap-1.5 ${
                activeTab === 'products' ? 'bg-white text-emerald-600 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <ShoppingBag className="w-3.5 h-3.5" />
              Sản phẩm &amp; Chiết khấu
            </button>
            <button
              onClick={() => setActiveTab('connections')}
              className={`px-3 py-1.5 rounded-md text-xs font-semibold transition cursor-pointer flex items-center gap-1.5 ${
                activeTab === 'connections' ? 'bg-white text-indigo-600 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Link2 className="w-3.5 h-3.5" />
              Kết nối nguồn ({Object.values(connections).filter((c) => c.status === 'connected').length}/5)
            </button>
          </div>

          <div className="flex items-center gap-2">
            <button
              onClick={handleSyncNow}
              disabled={busyAction !== null}
              className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-xs font-semibold flex items-center gap-1.5 transition cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${busyAction === 'sync' ? 'animate-spin' : ''}`} />
              {busyAction === 'sync' ? 'Đang đồng bộ...' : 'Đồng bộ ngay'}
            </button>

            <button
              onClick={() => signOut(auth)}
              title="Đăng xuất"
              className="p-2 rounded-lg border border-slate-200 hover:bg-slate-100 text-slate-600 cursor-pointer"
            >
              <LogOut className="w-4 h-4" />
            </button>
          </div>
        </div>
      </header>

      <main className="max-w-7xl mx-auto px-4 sm:px-6 py-6 space-y-6">
        {banner && (
          <div
            className={`p-3.5 rounded-xl border text-sm flex items-center justify-between gap-3 ${
              banner.type === 'success'
                ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                : 'bg-rose-50 border-rose-200 text-rose-800'
            }`}
          >
            <div className="flex items-center gap-2">
              {banner.type === 'success' ? (
                <CheckCircle2 className="w-4 h-4 shrink-0" />
              ) : (
                <AlertCircle className="w-4 h-4 shrink-0" />
              )}
              <span>{banner.text}</span>
            </div>
            <button onClick={() => setBanner(null)} className="text-xs font-semibold underline cursor-pointer">
              Đóng
            </button>
          </div>
        )}

        {activeTab === 'overview' && (
          <>
            {/* Filter & Quick Actions */}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2">
                {([7, 14, 30, 90, 365] as const).map((d) => (
                  <button
                    key={d}
                    onClick={() => setRangeDays(d)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-semibold border transition cursor-pointer ${
                      rangeDays === d
                        ? 'bg-slate-900 text-white border-slate-900'
                        : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
                    }`}
                  >
                    {d === 365 ? 'Toàn bộ 2026' : `${d} ngày`}
                  </button>
                ))}
              </div>

              <div className="flex items-center gap-2">
                <label className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-emerald-600 text-white hover:bg-emerald-700 flex items-center gap-1.5 transition cursor-pointer">
                  <FileSpreadsheet className="w-3.5 h-3.5" />
                  {busyAction === 'upload_kqkd' ? 'Đang đọc file...' : 'Upload KQKD (.xlsx)'}
                  <input
                    type="file"
                    accept=".xlsx,.xls"
                    className="hidden"
                    disabled={busyAction !== null}
                    onChange={async (e) => {
                      const file = e.target.files?.[0];
                      e.target.value = '';
                      if (!file) return;
                      setBusyAction('upload_kqkd');
                      setBanner(null);
                      try {
                        const buf = await file.arrayBuffer();
                        const bytes = new Uint8Array(buf);
                        let bin = '';
                        for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
                        const contentBase64 = btoa(bin);
                        const res = await callApi('/api/upload-kqkd', 'POST', {
                          filename: file.name,
                          contentBase64,
                        });
                        setBanner({
                          type: 'success',
                          text: `Đã nhập xong ${file.name} (${res.recordsUpdated} ngày có phát sinh thu/chi)!`,
                        });
                      } catch (err) {
                        setBanner({
                          type: 'error',
                          text: err instanceof Error ? err.message : 'Lỗi đọc file KQKD.',
                        });
                      } finally {
                        setBusyAction(null);
                      }
                    }}
                  />
                </label>
                <button
                  onClick={handleSeedSample}
                  disabled={busyAction !== null}
                  className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-amber-50 text-amber-800 border border-amber-200 hover:bg-amber-100 flex items-center gap-1.5 transition cursor-pointer"
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  Nạp dữ liệu mẫu 30 ngày
                </button>
                {metrics.length > 0 && (
                  <button
                    onClick={handleClearMetrics}
                    disabled={busyAction !== null}
                    className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-white text-slate-600 border border-slate-200 hover:bg-rose-50 hover:text-rose-600 flex items-center gap-1.5 transition cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    Xóa số liệu
                  </button>
                )}
              </div>
            </div>

            {metrics.length === 0 ? (
              <div className="bg-white rounded-2xl border border-slate-200 p-10 text-center space-y-4">
                <Database className="w-10 h-10 text-indigo-500 mx-auto" />
                <h2 className="text-lg font-bold text-slate-900">Chưa có dữ liệu hiển thị</h2>
                <p className="text-sm text-slate-500 max-w-md mx-auto">
                  Bạn có thể bấm <strong>Nạp dữ liệu mẫu 30 ngày</strong> để xem trước giao diện báo cáo, hoặc chuyển sang tab{' '}
                  <strong>Kết nối nguồn</strong> để gắn Haravan, Google Ads, Meta Ads và Google Drive.
                </p>
                <div className="flex items-center justify-center gap-3">
                  <button
                    onClick={handleSeedSample}
                    disabled={busyAction !== null}
                    className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-semibold cursor-pointer"
                  >
                    Nạp dữ liệu mẫu ngay
                  </button>
                  <button
                    onClick={() => setActiveTab('connections')}
                    className="px-4 py-2 rounded-xl border border-slate-200 hover:bg-slate-50 text-slate-700 text-sm font-semibold cursor-pointer"
                  >
                    Đi tới Kết nối nguồn
                  </button>
                </div>
              </div>
            ) : (
              <>
                {/* KPI Cards */}
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 gap-4">
                  <div className="bg-white p-4 rounded-xl border border-slate-200">
                    <div className="flex items-center justify-between text-xs font-medium text-slate-500 mb-1">
                      <span>Doanh thu (Haravan)</span>
                      <ShoppingBag className="w-4 h-4 text-indigo-600" />
                    </div>
                    <div className="text-xl font-bold text-slate-900">{formatVND(summary.revenue)}</div>
                    <div className="text-xs text-slate-500 mt-1">
                      {summary.orders.toLocaleString('vi-VN')} đơn • AOV {formatCompactVND(summary.aov)}
                    </div>
                  </div>

                  <div className="bg-white p-4 rounded-xl border border-slate-200">
                    <div className="flex items-center justify-between text-xs font-medium text-slate-500 mb-1">
                      <span>Lợi nhuận ròng</span>
                      <DollarSign className="w-4 h-4 text-emerald-600" />
                    </div>
                    {summary.daysWithCost > 0 ? (
                      <>
                        <div className={`text-xl font-bold ${summary.netProfit >= 0 ? 'text-emerald-600' : 'text-rose-600'}`}>
                          {formatVND(summary.netProfit)}
                        </div>
                        <div className="text-xs text-slate-500 mt-1">
                          Biên LN ({summary.daysWithCost} ngày có KQKD): {summary.margin.toFixed(1)}%
                        </div>
                      </>
                    ) : (
                      <>
                        <div className="text-base font-semibold text-slate-500 mt-1">Chưa có KQKD</div>
                        <div className="text-xs text-slate-400 mt-1">Chưa có giá vốn &amp; chi phí trong kỳ này</div>
                      </>
                    )}
                  </div>

                  <div className="bg-white p-4 rounded-xl border border-slate-200">
                    <div className="flex items-center justify-between text-xs font-medium text-slate-500 mb-1">
                      <span>Tổng chi phí Ads</span>
                      <TrendingUp className="w-4 h-4 text-pink-600" />
                    </div>
                    <div className="text-xl font-bold text-slate-900">{formatVND(summary.totalAds)}</div>
                    <div className="text-xs text-slate-500 mt-1">
                      ROAS tổng: <strong className="text-slate-700">{summary.roas.toFixed(2)}x</strong>
                    </div>
                  </div>

                  <div className="bg-white p-4 rounded-xl border border-slate-200">
                    <div className="flex items-center justify-between text-xs font-medium text-slate-500 mb-1">
                      <span>Traffic Website</span>
                      <Globe className="w-4 h-4 text-sky-600" />
                    </div>
                    <div className="text-xl font-bold text-slate-900">{summary.traffic.toLocaleString('vi-VN')}</div>
                    <div className="text-xs text-slate-500 mt-1">Tỷ lệ chuyển đổi: {summary.cr.toFixed(2)}%</div>
                  </div>

                  <button
                    type="button"
                    onClick={() => setActiveTab('costs')}
                    className="bg-white p-4 rounded-xl border border-slate-200 hover:border-amber-300 hover:shadow-sm transition text-left cursor-pointer"
                  >
                    <div className="flex items-center justify-between text-xs font-medium text-slate-500 mb-1">
                      <span>Giá vốn &amp; Vận hành</span>
                      <Activity className="w-4 h-4 text-amber-600" />
                    </div>
                    <div className="text-xl font-bold text-slate-900">
                      {formatVND(summary.cogs + summary.operating)}
                    </div>
                    <div className="text-xs text-slate-500 mt-1">
                      COGS {formatCompactVND(summary.cogs)} • VH {formatCompactVND(summary.operating)}
                    </div>
                    <div className="text-[11px] text-amber-600 font-semibold mt-0.5">
                      Bấm tách 2 ô chi tiết →
                    </div>
                  </button>

                  <div className="bg-white p-4 rounded-xl border border-slate-200">
                    <div className="flex items-center justify-between text-xs font-medium text-slate-500 mb-1">
                      <span>Tỷ lệ bảo hành</span>
                      <AlertCircle className="w-4 h-4 text-rose-500" />
                    </div>
                    <div className="text-xl font-bold text-rose-600">{summary.warrantyRate.toFixed(2)}%</div>
                    <div className="text-xs text-slate-500 mt-1">
                      {summary.warrantyOrders.toLocaleString('vi-VN')} BH / {summary.orders.toLocaleString('vi-VN')} tổng đơn
                    </div>
                  </div>
                </div>

                {/* Charts Row */}
                <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
                  <div className="lg:col-span-2 bg-white p-5 rounded-2xl border border-slate-200">
                    <h3 className="text-sm font-bold text-slate-900 mb-4">
                      Doanh thu, Chi phí Ads & Lợi nhuận ròng theo ngày
                    </h3>
                    <div className="h-72">
                      <ResponsiveContainer width="100%" height="100%">
                        <AreaChart data={filteredMetrics}>
                          <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                          <XAxis dataKey="date" tickFormatter={(v) => String(v).slice(5)} tick={{ fontSize: 11 }} />
                          <YAxis tickFormatter={formatCompactVND} tick={{ fontSize: 11 }} />
                          <Tooltip formatter={(v: number) => formatVND(v)} />
                          <Legend />
                          <Area
                            type="monotone"
                            dataKey="revenue"
                            name="Doanh thu"
                            stroke="#4f46e5"
                            fill="#eef2ff"
                            strokeWidth={2}
                          />
                          <Area
                            type="monotone"
                            dataKey="netProfit"
                            name="Lợi nhuận ròng"
                            stroke="#10b981"
                            fill="#ecfdf5"
                            strokeWidth={2}
                          />
                          <Area
                            type="monotone"
                            dataKey="metaAdsSpend"
                            name="Meta Ads"
                            stroke="#ec4899"
                            fill="#fdf2f8"
                            strokeWidth={1.5}
                          />
                        </AreaChart>
                      </ResponsiveContainer>
                    </div>
                  </div>

                  <div className="bg-white p-5 rounded-2xl border border-slate-200">
                    <h3 className="text-sm font-bold text-slate-900 mb-4">Cơ cấu chi phí ({rangeDays} ngày)</h3>
                    <div className="h-72">
                      <ResponsiveContainer width="100%" height="100%">
                        <PieChart>
                          <Pie
                            data={costBreakdown}
                            dataKey="value"
                            nameKey="name"
                            innerRadius={55}
                            outerRadius={85}
                            paddingAngle={3}
                          >
                            {costBreakdown.map((entry) => (
                              <Cell key={entry.name} fill={entry.color} />
                            ))}
                          </Pie>
                          <Tooltip formatter={(v: number) => formatVND(v)} />
                          <Legend />
                        </PieChart>
                      </ResponsiveContainer>
                    </div>
                  </div>
                </div>

                {/* Staff Revenue Ranking Chart (7 / 30 / 90 days) */}
                <div className="bg-white p-5 rounded-2xl border border-slate-200">
                  <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
                    <div>
                      <h3 className="text-sm font-bold text-slate-900">
                        Hoa hồng của các em ({staffRangeDays} ngày gần nhất)
                      </h3>
                    </div>
                    <div className="flex items-center gap-1.5 bg-slate-100 p-1 rounded-lg">
                      {([7, 30, 90] as const).map((d) => (
                        <button
                          key={d}
                          type="button"
                          onClick={() => setStaffRangeDays(d)}
                          className={`px-3 py-1 rounded-md text-xs font-semibold transition cursor-pointer ${
                            staffRangeDays === d
                              ? 'bg-white text-indigo-600 shadow-xs'
                              : 'text-slate-600 hover:text-slate-900'
                          }`}
                        >
                          {d} ngày
                        </button>
                      ))}
                    </div>
                  </div>
                  {staffRanking.length === 0 ? (
                    <div className="py-10 text-center text-xs text-slate-500">
                      Chưa có dữ liệu tiền nhân viên trong {staffRangeDays} ngày qua. Hãy bấm <strong>&ldquo;Đồng bộ ngay&rdquo;</strong> để kéo dữ liệu chi tiết từ Haravan.
                    </div>
                  ) : (
                    <div className="h-72">
                      <ResponsiveContainer width="100%" height="100%">
                        <BarChart data={staffRanking}>
                          <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                          <XAxis dataKey="name" tick={{ fontSize: 12, fontWeight: 600 }} />
                          <YAxis tickFormatter={formatCompactVND} tick={{ fontSize: 11 }} />
                          <Tooltip formatter={(v: number) => formatVND(v)} />
                          <Bar dataKey="revenue" name="Tiền kiếm được (VNĐ)" fill="#4f46e5" radius={[6, 6, 0, 0]} />
                        </BarChart>
                      </ResponsiveContainer>
                    </div>
                  )}
                </div>

                {/* Traffic & Orders Chart */}
                <div className="bg-white p-5 rounded-2xl border border-slate-200">
                  <h3 className="text-sm font-bold text-slate-900 mb-4">Traffic Website & Số đơn hàng theo ngày</h3>
                  <div className="h-64">
                    <ResponsiveContainer width="100%" height="100%">
                      <BarChart data={filteredMetrics}>
                        <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                        <XAxis dataKey="date" tickFormatter={(v) => String(v).slice(5)} tick={{ fontSize: 11 }} />
                        <YAxis yAxisId="left" tick={{ fontSize: 11 }} />
                        <YAxis yAxisId="right" orientation="right" tick={{ fontSize: 11 }} />
                        <Tooltip />
                        <Legend />
                        <Bar yAxisId="left" dataKey="trafficSessions" name="Traffic (Phiên)" fill="#38bdf8" radius={[4, 4, 0, 0]} />
                        <Bar yAxisId="right" dataKey="orders" name="Đơn hàng" fill="#4f46e5" radius={[4, 4, 0, 0]} />
                      </BarChart>
                    </ResponsiveContainer>
                  </div>
                </div>

                {/* Haravan 2026 Breakdown: Chi nhánh, Nhân viên, Kênh bán & Khách quay lại */}
                {snapshot?.haravanSummary && (
                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                    <div className="bg-white rounded-2xl border border-slate-200 overflow-hidden">
                      <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
                        <h3 className="text-sm font-bold text-slate-900">Haravan 2026 theo Chi nhánh &amp; Kênh bán</h3>
                        <span className="text-xs text-slate-500">
                          POS: {snapshot.haravanSummary.posOrders} • Web: {snapshot.haravanSummary.webOrders} • Hủy: {snapshot.haravanSummary.cancelledOrders}
                        </span>
                      </div>
                      <div className="overflow-x-auto">
                        <table className="w-full text-xs text-left">
                          <thead className="bg-slate-50 text-slate-600 font-semibold border-b border-slate-200">
                            <tr>
                              <th className="px-4 py-2.5">Chi nhánh / Kênh</th>
                              <th className="px-4 py-2.5 text-right">Đơn hàng</th>
                              <th className="px-4 py-2.5 text-right">Doanh thu</th>
                              <th className="px-4 py-2.5 text-right">Bảo hành</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100">
                            {snapshot.haravanSummary.byBranch.map((b) => (
                              <tr key={b.name} className="hover:bg-slate-50">
                                <td className="px-4 py-2.5 font-medium text-slate-900">{b.name}</td>
                                <td className="px-4 py-2.5 text-right">{b.orders.toLocaleString('vi-VN')}</td>
                                <td className="px-4 py-2.5 text-right font-semibold">{formatVND(b.revenue)}</td>
                                <td className="px-4 py-2.5 text-right text-rose-600">
                                  {b.warrantyOrders} ({b.orders > 0 ? ((b.warrantyOrders / b.orders) * 100).toFixed(1) : '0.0'}%)
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                      <div className="px-5 py-3 bg-slate-50 border-t border-slate-100 text-xs text-slate-600 space-y-2">
                        <div className="flex items-center justify-between">
                          <span>
                            Khách hàng quay lại (2026, mua &gt; 1 lần):{' '}
                            <strong className="text-indigo-600">
                              {snapshot.haravanSummary.returningCustomers}/{snapshot.haravanSummary.uniqueCustomers}
                            </strong>{' '}
                            ({snapshot.haravanSummary.uniqueCustomers > 0
                              ? ((snapshot.haravanSummary.returningCustomers / snapshot.haravanSummary.uniqueCustomers) * 100).toFixed(1)
                              : '0.0'}%)
                          </span>
                        </div>
                        {(snapshot.haravanSummary as {
                          retentionByWindow?: Record<
                            string,
                            { label: string; uniqueCustomers: number; returningCustomers: number; retentionRate: number; churnRate: number }
                          >;
                        }).retentionByWindow && (
                          <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 pt-1.5 border-t border-slate-200/70">
                            {(['30d', '60d', '90d', '180d', '365d'] as const).map((k) => {
                              const w = (
                                snapshot.haravanSummary as {
                                  retentionByWindow?: Record<
                                    string,
                                    { label: string; uniqueCustomers: number; returningCustomers: number; retentionRate: number; churnRate: number }
                                  >;
                                }
                              ).retentionByWindow?.[k];
                              if (!w) return null;
                              return (
                                <div key={k} className="bg-white rounded-lg border border-slate-200 px-2.5 py-1.5">
                                  <div className="text-[11px] font-semibold text-slate-500">{w.label}</div>
                                  <div className="text-xs font-bold text-indigo-600 mt-0.5">
                                    Quay lại: {w.retentionRate.toFixed(1)}%
                                  </div>
                                  <div className="text-[11px] font-semibold text-rose-600">
                                    Rời bỏ: {w.churnRate.toFixed(1)}%
                                  </div>
                                  <div className="text-[10px] text-slate-400">
                                    {w.returningCustomers}/{w.uniqueCustomers} khách
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="bg-white rounded-2xl border border-slate-200 overflow-hidden">
                      <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
                        <h3 className="text-sm font-bold text-slate-900">Top Nhân viên &amp; Tỷ lệ Bảo hành (2026)</h3>
                        <span className="text-xs text-slate-500">{snapshot.haravanSummary.byStaff.length} nhân viên</span>
                      </div>
                      <div className="overflow-x-auto max-h-72">
                        <table className="w-full text-xs text-left">
                          <thead className="bg-slate-50 text-slate-600 font-semibold border-b border-slate-200 sticky top-0">
                            <tr>
                              <th className="px-4 py-2.5">Nhân viên</th>
                              <th className="px-4 py-2.5 text-right">Số bill</th>
                              <th className="px-4 py-2.5 text-right">Doanh số</th>
                              <th className="px-4 py-2.5 text-right">Ca bảo hành</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100">
                            {snapshot.haravanSummary.byStaff.map((s) => (
                              <tr key={s.name} className="hover:bg-slate-50">
                                <td className="px-4 py-2.5 font-medium text-slate-900">{s.name}</td>
                                <td className="px-4 py-2.5 text-right">{s.orders.toLocaleString('vi-VN')}</td>
                                <td className="px-4 py-2.5 text-right font-semibold">{formatVND(s.revenue)}</td>
                                <td className="px-4 py-2.5 text-right text-rose-600">
                                  {s.warrantyOrders} ({s.orders > 0 ? ((s.warrantyOrders / s.orders) * 100).toFixed(1) : '0.0'}%)
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  </div>
                )}

                {/* Heatmap Giờ vàng & Ngày đông khách (Thứ 2 -> CN, 9h -> 21h, giờ bill - 15 phút) */}
                {(() => {
                  type HmBucket = { all?: Record<string, number>; q1?: Record<string, number>; q5?: Record<string, number> };
                  const hmRaw = (snapshot?.haravanSummary as {
                    trafficHeatmap?: HmBucket & { '2026'?: HmBucket; '90d'?: HmBucket; '30d'?: HmBucket };
                  } | undefined)?.trafficHeatmap;
                  const hmPeriod: HmBucket | undefined = hmRaw?.[heatmapRange] || (hmRaw?.all ? hmRaw : undefined);
                  const hmData = hmPeriod?.[heatmapBranch] || hmPeriod?.all;
                  const hmRefAll = hmPeriod?.all || hmData;
                  const days = ['Thứ 2', 'Thứ 3', 'Thứ 4', 'Thứ 5', 'Thứ 6', 'Thứ 7', 'Chủ Nhật'];
                  const hours = [9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21];

                  // Luôn dùng cùng 1 hệ quy chiếu (max của Tất cả trong cùng timeline) để so sánh công bằng giữa Tất cả / Q1 / Q5
                  let maxVal = 0;
                  if (hmRefAll) {
                    for (const h of hours) {
                      for (let d = 0; d < 7; d += 1) {
                        const c = hmRefAll[`${h}_${d}`] || 0;
                        if (c > maxVal) maxVal = c;
                      }
                    }
                  }

                  const topSlots: Array<{ label: string; count: number }> = [];
                  if (hmData) {
                    for (const h of hours) {
                      for (let d = 0; d < 7; d += 1) {
                        const c = hmData[`${h}_${d}`] || 0;
                        if (c > 0) topSlots.push({ label: `${days[d]} ${h}h`, count: c });
                      }
                    }
                  }
                  topSlots.sort((a, b) => b.count - a.count);

                  const cellStyle = (c: number) => {
                    if (c === 0 || maxVal === 0) return 'bg-slate-50 text-slate-400';
                    const ratio = c / maxVal;
                    if (ratio > 0.75) return 'bg-rose-500 text-white font-bold';
                    if (ratio > 0.5) return 'bg-amber-300 text-amber-950 font-semibold';
                    if (ratio > 0.25) return 'bg-indigo-200 text-indigo-900 font-medium';
                    return 'bg-indigo-50 text-indigo-700';
                  };

                  const t25 = Math.round(maxVal * 0.25);
                  const t50 = Math.round(maxVal * 0.5);
                  const t75 = Math.round(maxVal * 0.75);
                  const rangeDesc =
                    heatmapRange === '30d'
                      ? '30 ngày gần nhất'
                      : heatmapRange === '90d'
                        ? '90 ngày gần nhất'
                        : 'Toàn bộ 2026 (01/01/2026 – hiện tại)';

                  return (
                    <div className="bg-white rounded-2xl border border-slate-200 p-5">
                      <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
                        <div>
                          <h3 className="text-sm font-bold text-slate-900">
                            Heatmap Giờ vàng &amp; Ngày đông khách ({rangeDesc})
                          </h3>
                          <p className="text-xs text-slate-500 mt-0.5">
                            Giờ xuất bill Haravan trừ 15 phút (9h–21h) • Dùng chung 1 thang màu chuẩn theo mốc đỉnh ({maxVal} bill)
                          </p>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <div className="flex items-center gap-1 bg-slate-100 p-1 rounded-lg">
                            {(
                              [
                                { k: '30d', label: '30 ngày' },
                                { k: '90d', label: '90 ngày' },
                                { k: '2026', label: 'Toàn bộ 2026' },
                              ] as const
                            ).map((opt) => (
                              <button
                                key={opt.k}
                                type="button"
                                onClick={() => setHeatmapRange(opt.k)}
                                className={`px-2.5 py-1 rounded-md text-xs font-semibold transition cursor-pointer ${
                                  heatmapRange === opt.k
                                    ? 'bg-white text-slate-900 shadow-xs'
                                    : 'text-slate-600 hover:text-slate-900'
                                }`}
                              >
                                {opt.label}
                              </button>
                            ))}
                          </div>
                          <div className="flex items-center gap-1 bg-slate-100 p-1 rounded-lg">
                            {(
                              [
                                { k: 'all', label: 'Tất cả' },
                                { k: 'q1', label: 'Quận 1' },
                                { k: 'q5', label: 'Quận 5' },
                              ] as const
                            ).map((opt) => (
                              <button
                                key={opt.k}
                                type="button"
                                onClick={() => setHeatmapBranch(opt.k)}
                                className={`px-2.5 py-1 rounded-md text-xs font-semibold transition cursor-pointer ${
                                  heatmapBranch === opt.k
                                    ? 'bg-white text-indigo-600 shadow-xs'
                                    : 'text-slate-600 hover:text-slate-900'
                                }`}
                              >
                                {opt.label}
                              </button>
                            ))}
                          </div>
                        </div>
                      </div>

                      {!hmData ? (
                        <div className="py-8 text-center text-xs text-slate-500">
                          Chưa có dữ liệu Heatmap. Hãy bấm <strong>&ldquo;Đồng bộ ngay&rdquo;</strong> để tính toán từ đơn hàng Haravan.
                        </div>
                      ) : (
                        <>
                          <div className="overflow-x-auto">
                            <table className="w-full text-xs border-separate border-spacing-1">
                              <thead>
                                <tr>
                                  <th className="px-2 py-1.5 text-left text-slate-500 font-semibold w-16">Giờ</th>
                                  {days.map((dayLabel) => (
                                    <th key={dayLabel} className="px-2 py-1.5 text-center text-slate-700 font-semibold">
                                      {dayLabel}
                                    </th>
                                  ))}
                                </tr>
                              </thead>
                              <tbody>
                                {hours.map((h) => (
                                  <tr key={h}>
                                    <td className="px-2 py-1.5 font-semibold text-slate-600 whitespace-nowrap">
                                      {String(h).padStart(2, '0')}:00
                                    </td>
                                    {days.map((dayLabel, dIdx) => {
                                      const c = hmData[`${h}_${dIdx}`] || 0;
                                      return (
                                        <td
                                          key={`${h}_${dIdx}`}
                                          title={`${dayLabel} • ${h}:00–${h}:59: ${c} bill`}
                                          className={`px-2 py-2 text-center rounded-lg transition ${cellStyle(c)}`}
                                        >
                                          {c}
                                        </td>
                                      );
                                    })}
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>

                          <div className="mt-3 pt-3 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
                            <div className="flex flex-wrap items-center gap-2">
                              <span>Thang màu chung:</span>
                              <span className="px-2 py-0.5 rounded bg-slate-50 text-slate-500 border border-slate-200">0</span>
                              <span className="px-2 py-0.5 rounded bg-indigo-50 text-indigo-700">1–{t25}</span>
                              <span className="px-2 py-0.5 rounded bg-indigo-200 text-indigo-900">{t25 + 1}–{t50}</span>
                              <span className="px-2 py-0.5 rounded bg-amber-300 text-amber-950">{t50 + 1}–{t75}</span>
                              <span className="px-2 py-0.5 rounded bg-rose-500 text-white font-semibold">&gt;{t75} bill</span>
                            </div>
                            {topSlots.length > 0 && (
                              <div>
                                Khung giờ vàng:{' '}
                                <strong className="text-rose-600">
                                  {topSlots
                                    .slice(0, 3)
                                    .map((s) => `${s.label} (${s.count})`)
                                    .join(' • ')}
                                </strong>
                              </div>
                            )}
                          </div>
                        </>
                      )}
                    </div>
                  );
                })()}

                {/* Daily Table */}
                <div className="bg-white rounded-2xl border border-slate-200 overflow-hidden">
                  <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
                    <h3 className="text-sm font-bold text-slate-900">Chi tiết số liệu theo ngày</h3>
                    <span className="text-xs text-slate-500">Hiển thị {filteredMetrics.length} ngày</span>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs text-left">
                      <thead className="bg-slate-50 text-slate-600 font-semibold border-b border-slate-200">
                        <tr>
                          <th className="px-4 py-3">Ngày</th>
                          <th className="px-4 py-3 text-right">Traffic</th>
                          <th className="px-4 py-3 text-right">Đơn hàng</th>
                          <th className="px-4 py-3 text-right">Doanh thu</th>
                          <th className="px-4 py-3 text-right">Google Ads</th>
                          <th className="px-4 py-3 text-right">Meta Ads</th>
                          <th className="px-4 py-3 text-right">Giá vốn + VH</th>
                          <th className="px-4 py-3 text-right">Lợi nhuận ròng</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {[...filteredMetrics].reverse().map((m) => {
                          const hasCost = Boolean(m.hasKqkd) || kqkdMonths.has(m.date.slice(0, 7)) || (m.cogs || 0) > 0 || (m.operatingCost || 0) > 0;
                          const dayProfit = hasCost
                            ? (m.revenue || 0) - (m.cogs || 0) - (m.operatingCost || 0) - (m.googleAdsSpend || 0) - (m.metaAdsSpend || 0)
                            : null;
                          return (
                            <tr key={m.date} className="hover:bg-slate-50">
                              <td className="px-4 py-2.5 font-medium text-slate-900">{m.date}</td>
                              <td className="px-4 py-2.5 text-right">{(m.trafficSessions || 0).toLocaleString('vi-VN')}</td>
                              <td className="px-4 py-2.5 text-right">{m.orders || 0}</td>
                              <td className="px-4 py-2.5 text-right font-medium">{formatVND(m.revenue)}</td>
                              <td className="px-4 py-2.5 text-right text-amber-700">{formatVND(m.googleAdsSpend)}</td>
                              <td className="px-4 py-2.5 text-right text-pink-700">{formatVND(m.metaAdsSpend)}</td>
                              <td className="px-4 py-2.5 text-right text-slate-600">
                                {hasCost ? formatVND((m.cogs || 0) + (m.operatingCost || 0)) : '—'}
                              </td>
                              <td
                                className={`px-4 py-2.5 text-right font-bold ${
                                  dayProfit === null
                                    ? 'text-slate-400 font-normal'
                                    : dayProfit >= 0
                                      ? 'text-emerald-600'
                                      : 'text-rose-600'
                                }`}
                              >
                                {dayProfit === null ? '—' : formatVND(dayProfit)}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              </>
            )}
          </>
        )}

        {activeTab === 'costs' && (() => {
          const totalCost = summary.cogs + summary.operating;
          const cogsShare = totalCost > 0 ? (summary.cogs / totalCost) * 100 : 0;
          const opShare = totalCost > 0 ? (summary.operating / totalCost) * 100 : 0;
          const costDays = filteredMetrics.filter((m) => (m.cogs || 0) > 0 || (m.operatingCost || 0) > 0);
          return (
            <div className="space-y-6">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  {([7, 14, 30, 90, 365] as const).map((d) => (
                    <button
                      key={d}
                      onClick={() => setRangeDays(d)}
                      className={`px-3 py-1.5 rounded-lg text-xs font-semibold border transition cursor-pointer ${
                        rangeDays === d
                          ? 'bg-slate-900 text-white border-slate-900'
                          : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
                      }`}
                    >
                      {d === 365 ? 'Toàn bộ 2026' : `${d} ngày`}
                    </button>
                  ))}
                </div>
                <span className="text-xs text-slate-500">
                  Nguồn: Bộ file <strong>KQKD - PUKI THÁNG 01–11.2026.xlsx</strong> (tab BCDT &amp; BẢNG LƯƠNG)
                </span>
              </div>

              {/* 2 Split Cards: Giá vốn nhập hàng & Chi phí vận hành */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
                <div className="bg-white p-6 rounded-2xl border border-slate-200">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold uppercase tracking-wide text-indigo-600">
                      1. Giá vốn nhập hàng (COGS)
                    </span>
                    <span className="text-xs px-2.5 py-0.5 rounded-full bg-indigo-50 text-indigo-700 font-semibold">
                      {cogsShare.toFixed(1)}% tổng chi
                    </span>
                  </div>
                  <div className="text-2xl font-bold text-slate-900 mt-2">{formatVND(summary.cogs)}</div>
                  <p className="text-xs text-slate-500 mt-2">
                    Bao gồm nhóm cột <strong>HÀNG</strong> trong tab BCDT: PPF, Decal - US, Phụ kiện, Cường lực, Linh tinh (cộng gộp Q1 + Q5).
                  </p>
                </div>

                <div className="bg-white p-6 rounded-2xl border border-slate-200">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold uppercase tracking-wide text-amber-600">
                      2. Chi phí vận hành &amp; Lương (VH)
                    </span>
                    <span className="text-xs px-2.5 py-0.5 rounded-full bg-amber-50 text-amber-700 font-semibold">
                      {opShare.toFixed(1)}% tổng chi
                    </span>
                  </div>
                  <div className="text-2xl font-bold text-slate-900 mt-2">{formatVND(summary.operating)}</div>
                  <p className="text-xs text-slate-500 mt-2">
                    Bao gồm tiền thuê nhà, quản lý, điện nước, lương nhân viên và chi tiêu khác (tab BCDT, đã trừ trùng Q.Cáo &amp; Bảng lương).
                  </p>
                </div>
              </div>

              {/* Stacked Bar Chart */}
              <div className="bg-white p-5 rounded-2xl border border-slate-200">
                <h3 className="text-sm font-bold text-slate-900 mb-4">
                  Biểu đồ Giá vốn nhập hàng vs Chi phí vận hành theo ngày
                </h3>
                {costDays.length === 0 ? (
                  <div className="py-12 text-center text-xs text-slate-500">
                    Chưa có dữ liệu KQKD trong {rangeDays === 365 ? 'năm 2026' : `${rangeDays} ngày gần nhất`}. Hãy chọn khoảng thời gian rộng hơn (30/90 ngày hoặc Toàn bộ 2026) hoặc upload file KQKD tháng 12.2026.
                  </div>
                ) : (
                  <div className="h-72">
                    <ResponsiveContainer width="100%" height="100%">
                      <BarChart data={costDays}>
                        <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                        <XAxis dataKey="date" tickFormatter={(v) => String(v).slice(5)} tick={{ fontSize: 11 }} />
                        <YAxis tickFormatter={formatCompactVND} tick={{ fontSize: 11 }} />
                        <Tooltip formatter={(v: number) => formatVND(v)} />
                        <Legend />
                        <Bar dataKey="cogs" name="Giá vốn nhập hàng (COGS)" stackId="cost" fill="#4f46e5" />
                        <Bar dataKey="operatingCost" name="Chi phí vận hành & Lương" stackId="cost" fill="#f59e0b" radius={[4, 4, 0, 0]} />
                      </BarChart>
                    </ResponsiveContainer>
                  </div>
                )}
              </div>

              {/* Detailed Table */}
              {costDays.length > 0 && (
                <div className="bg-white rounded-2xl border border-slate-200 overflow-hidden">
                  <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
                    <h3 className="text-sm font-bold text-slate-900">Chi tiết Giá vốn &amp; Vận hành theo ngày</h3>
                    <span className="text-xs text-slate-500">{costDays.length} ngày có phát sinh KQKD</span>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs text-left">
                      <thead className="bg-slate-50 text-slate-600 font-semibold border-b border-slate-200">
                        <tr>
                          <th className="px-4 py-3">Ngày</th>
                          <th className="px-4 py-3 text-right">Doanh thu</th>
                          <th className="px-4 py-3 text-right">Giá vốn (COGS)</th>
                          <th className="px-4 py-3 text-right">Vận hành &amp; Lương</th>
                          <th className="px-4 py-3 text-right">Tổng COGS + VH</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {[...costDays].reverse().map((m) => (
                          <tr key={m.date} className="hover:bg-slate-50">
                            <td className="px-4 py-2.5 font-medium text-slate-900">{m.date}</td>
                            <td className="px-4 py-2.5 text-right">{formatVND(m.revenue)}</td>
                            <td className="px-4 py-2.5 text-right font-semibold text-indigo-700">{formatVND(m.cogs)}</td>
                            <td className="px-4 py-2.5 text-right font-semibold text-amber-700">{formatVND(m.operatingCost)}</td>
                            <td className="px-4 py-2.5 text-right font-bold text-slate-900">
                              {formatVND((m.cogs || 0) + (m.operatingCost || 0))}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          );
        })()}

        {activeTab === 'churn' && (() => {
          type RetentionWindowItem = {
            label: string;
            uniqueCustomers: number;
            returningCustomers: number;
            warrantyWithinPeriodCustomers?: number;
            warranty60dCustomers?: number;
            retentionRate: number;
            churnRate: number;
          };
          type ProductChurnData = {
            warrantyDays?: number;
            uniqueCustomers: number;
            returningCustomers: number;
            warrantyWithinPeriodCustomers?: number;
            warranty60dCustomers?: number;
            byBranch: Array<{ name: string; orders: number; revenue: number; warrantyOrders: number }>;
            retentionByWindow: Record<string, RetentionWindowItem>;
          };
          const hs = snapshot?.haravanSummary as
            | {
                ppf1718Churn?: ProductChurnData;
                macbookChurn?: ProductChurnData;
                ppfOtherIphoneChurn?: ProductChurnData;
                cameraChurn?: ProductChurnData;
                ipadChurn?: ProductChurnData;
              }
            | undefined;

          const sections: Array<{ key: string; title: string; warrantyLabel: string; data?: ProductChurnData }> = [
            {
              key: 'ppf1718',
              title: '1. PPF Mobile iPhone 17/18 — Tỷ lệ rời bỏ (Churn Analysis)',
              warrantyLabel: '3 tháng (90 ngày)',
              data: hs?.ppf1718Churn,
            },
            {
              key: 'macbook',
              title: '2. MacBook — Tỷ lệ rời bỏ (Churn Analysis)',
              warrantyLabel: '12 tháng (365 ngày)',
              data: hs?.macbookChurn,
            },
            {
              key: 'otherIphone',
              title: '3. PPF Các dòng iPhone còn lại — Tỷ lệ rời bỏ (Churn Analysis)',
              warrantyLabel: '2 tháng (60 ngày)',
              data: hs?.ppfOtherIphoneChurn,
            },
            {
              key: 'camera',
              title: '4. Máy chụp hình (Máy ảnh) — Tỷ lệ rời bỏ (Churn Analysis)',
              warrantyLabel: '6 tháng (180 ngày)',
              data: hs?.cameraChurn,
            },
            {
              key: 'ipad',
              title: '5. iPad — Tỷ lệ rời bỏ (Churn Analysis)',
              warrantyLabel: '6 tháng (180 ngày)',
              data: hs?.ipadChurn,
            },
          ];

          return (
            <div className="space-y-6">
              {sections.map((sec) => {
                const d = sec.data;
                const wCustTotal = d?.warrantyWithinPeriodCustomers ?? d?.warranty60dCustomers ?? 0;
                return (
                  <div key={sec.key} className="bg-white rounded-2xl border border-slate-200 overflow-hidden">
                    <div className="px-5 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <h3 className="text-sm font-bold text-slate-900">{sec.title}</h3>
                        <p className="text-xs text-slate-500 mt-0.5">
                          Loại trừ các lượt quay lại bảo hành trong vòng <strong>{sec.warrantyLabel}</strong> để đo chính xác tỷ lệ khách quay lại mua tiếp vs rời bỏ
                        </p>
                      </div>
                      <button
                        onClick={handleSyncNow}
                        disabled={busyAction !== null}
                        className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
                      >
                        <RefreshCw className={`w-3.5 h-3.5 ${busyAction === 'sync' ? 'animate-spin' : ''}`} />
                        Cập nhật số liệu
                      </button>
                    </div>

                    {!d ? (
                      <div className="p-8 text-center text-sm text-slate-500">
                        Chưa có dữ liệu phân tích. Hãy bấm <strong>&ldquo;Cập nhật số liệu&rdquo;</strong> để hệ thống tính toán từ Haravan.
                      </div>
                    ) : (
                      <>
                        <div className="overflow-x-auto">
                          <table className="w-full text-xs text-left">
                            <thead className="bg-slate-50 text-slate-600 font-semibold border-b border-slate-200">
                              <tr>
                                <th className="px-4 py-2.5">Chi nhánh / Kênh</th>
                                <th className="px-4 py-2.5 text-right">Đơn hàng</th>
                                <th className="px-4 py-2.5 text-right">Doanh thu</th>
                                <th className="px-4 py-2.5 text-right">Bảo hành</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-100">
                              {d.byBranch.map((b) => (
                                <tr key={b.name} className="hover:bg-slate-50">
                                  <td className="px-4 py-2.5 font-medium text-slate-900">{b.name}</td>
                                  <td className="px-4 py-2.5 text-right">{b.orders.toLocaleString('vi-VN')}</td>
                                  <td className="px-4 py-2.5 text-right font-semibold">{formatVND(b.revenue)}</td>
                                  <td className="px-4 py-2.5 text-right text-rose-600">
                                    {b.warrantyOrders} ({b.orders > 0 ? ((b.warrantyOrders / b.orders) * 100).toFixed(1) : '0.0'}%)
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>

                        <div className="px-5 py-3 bg-slate-50 border-t border-slate-100 text-xs text-slate-600 space-y-2.5">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span>
                              Khách quay lại mua tiếp (đã trừ BH {sec.warrantyLabel}):{' '}
                              <strong className="text-indigo-600">
                                {d.returningCustomers}/{d.uniqueCustomers}
                              </strong>{' '}
                              ({d.uniqueCustomers > 0
                                ? ((d.returningCustomers / d.uniqueCustomers) * 100).toFixed(1)
                                : '0.0'}%)
                            </span>
                            <span className="text-[11px] text-amber-700 bg-amber-50 px-2.5 py-0.5 rounded-full font-medium">
                              Quay lại trong hạn BH ({sec.warrantyLabel}): {wCustTotal} khách
                            </span>
                          </div>

                          <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5 pt-2 border-t border-slate-200/70">
                            {(['30d', '60d', '90d', '180d', '365d'] as const).map((k) => {
                              const w = d.retentionByWindow?.[k];
                              if (!w) return null;
                              const wWarranty = w.warrantyWithinPeriodCustomers ?? w.warranty60dCustomers ?? 0;
                              return (
                                <div key={k} className="bg-white rounded-xl border border-slate-200 px-3 py-2">
                                  <div className="text-[11px] font-semibold text-slate-500">{w.label}</div>
                                  <div className="text-xs font-bold text-indigo-600 mt-0.5">
                                    Quay lại: {w.retentionRate.toFixed(1)}%
                                  </div>
                                  <div className="text-xs font-bold text-rose-600">
                                    Rời bỏ (Churn): {w.churnRate.toFixed(1)}%
                                  </div>
                                  <div className="text-[10px] text-slate-400 mt-0.5">
                                    {w.returningCustomers}/{w.uniqueCustomers} khách mua tiếp
                                  </div>
                                  <div className="text-[10px] text-amber-600">
                                    BH trong hạn: {wWarranty} khách
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          );
        })()}

        {activeTab === 'debt' && (
          <div className="space-y-6">
            <div className="bg-white rounded-2xl border border-slate-200 p-5 flex flex-wrap items-center justify-between gap-4">
              <div>
                <div className="text-xs font-medium text-slate-500">Tổng công nợ hiện tại (THEO DÕI CÔNG NỢ PK 2026)</div>
                <div className="text-2xl font-bold text-rose-600 mt-0.5">
                  {snapshot?.debtTotal !== undefined ? formatVND(snapshot.debtTotal) : 'Chưa đồng bộ'}
                </div>
              </div>
              <button
                onClick={handleSyncNow}
                disabled={busyAction !== null}
                className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${busyAction === 'sync' ? 'animate-spin' : ''}`} />
                Cập nhật Công nợ &amp; Tồn kho ngay
              </button>
            </div>

            {/* Tồn kho Q1 + Q5 */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div className="bg-white p-4 rounded-xl border border-slate-200">
                <div className="flex items-center justify-between gap-2">
                  <div className="text-xs font-medium text-slate-500">Tổng Tồn kho (Q1 + Q5)</div>
                  <ShoppingBag className="w-4 h-4 text-sky-600 shrink-0" />
                </div>
                {snapshot?.inventoryStatus === 'ok' ? (
                  <>
                    <div className="text-xl font-bold text-sky-700 mt-0.5">
                      {((snapshot.q1Qty || 0) + (snapshot.q5Qty || 0)).toLocaleString('vi-VN')} sản phẩm
                    </div>
                    <div className="text-xs text-slate-600 mt-0.5">
                      Giá vốn SKU:{' '}
                      <strong className="text-slate-900">
                        {formatVND(
                          (snapshot.q1CostValue || ((snapshot.q1Value || 0) * cogsPct) / 100) +
                            (snapshot.q5CostValue || ((snapshot.q5Value || 0) * cogsPct) / 100)
                        )}
                      </strong>
                    </div>
                    <div className="text-[11px] text-slate-400">
                      Khớp {((snapshot.q1MatchedQty || 0) + (snapshot.q5MatchedQty || 0)).toLocaleString('vi-VN')}/
                      {((snapshot.q1Qty || 0) + (snapshot.q5Qty || 0)).toLocaleString('vi-VN')} SP
                    </div>
                  </>
                ) : (
                  <div className="text-xs text-slate-500 mt-1">Bấm &ldquo;Đồng bộ ngay&rdquo; để lấy tổng tồn</div>
                )}
              </div>

              <div className="bg-white p-4 rounded-xl border border-slate-200">
                <div className="flex items-center justify-between gap-2">
                  <div className="text-xs font-medium text-slate-500">Tồn kho Quận 1 (Trần Quang Khải)</div>
                  <div className="flex items-center gap-1 text-[11px] text-slate-500">
                    <span>Giá vốn:</span>
                    <input
                      type="number"
                      min={1}
                      max={100}
                      value={cogsPct}
                      onChange={(e) => setCogsPct(Math.max(1, Math.min(100, Number(e.target.value) || 25)))}
                      className="w-11 px-1 py-0.5 border border-slate-200 rounded text-center font-semibold text-slate-700"
                    />
                    <span>%</span>
                  </div>
                </div>
                {snapshot?.inventoryStatus === 'ok' ? (
                  <>
                    <div className="text-xl font-bold text-indigo-600 mt-0.5">
                      {(snapshot.q1Qty || 0).toLocaleString('vi-VN')} sản phẩm
                    </div>
                    <div className="text-xs text-slate-600 mt-0.5">
                      Giá vốn SKU: <strong className="text-slate-900">{formatVND(snapshot.q1CostValue || ((snapshot.q1Value || 0) * cogsPct) / 100)}</strong>
                    </div>
                    <div className="text-[11px] text-slate-400">
                      Giá bán: {formatVND(snapshot.q1Value || 0)} • Khớp {snapshot.q1MatchedQty || 0}/{snapshot.q1Qty || 0} SP
                    </div>
                  </>
                ) : (
                  <div className="text-xs text-slate-500 mt-1">
                    {snapshot?.inventoryStatus === 'missing_permission'
                      ? 'Token Haravan thiếu quyền read_products — hãy dán Token mới vào tab Kết nối nguồn'
                      : 'Bấm "Đồng bộ ngay" để lấy tồn kho Q1'}
                  </div>
                )}
              </div>

              <div className="bg-white p-4 rounded-xl border border-slate-200">
                <div className="flex items-center justify-between gap-2">
                  <div className="text-xs font-medium text-slate-500">Tồn kho Quận 5 (Trần Phú)</div>
                  <ShoppingBag className="w-4 h-4 text-emerald-600 shrink-0" />
                </div>
                {snapshot?.inventoryStatus === 'ok' ? (
                  <>
                    <div className="text-xl font-bold text-emerald-600 mt-0.5">
                      {(snapshot.q5Qty || 0).toLocaleString('vi-VN')} sản phẩm
                    </div>
                    <div className="text-xs text-slate-600 mt-0.5">
                      Giá vốn SKU: <strong className="text-slate-900">{formatVND(snapshot.q5CostValue || ((snapshot.q5Value || 0) * cogsPct) / 100)}</strong>
                    </div>
                    <div className="text-[11px] text-slate-400">
                      Giá bán: {formatVND(snapshot.q5Value || 0)} • Khớp {snapshot.q5MatchedQty || 0}/{snapshot.q5Qty || 0} SP
                    </div>
                  </>
                ) : (
                  <div className="text-xs text-slate-500 mt-1">
                    {snapshot?.inventoryStatus === 'missing_permission'
                      ? 'Token Haravan thiếu quyền read_products — hãy dán Token mới vào tab Kết nối nguồn'
                      : 'Bấm "Đồng bộ ngay" để lấy tồn kho Q5'}
                  </div>
                )}
              </div>
            </div>

            {!snapshot?.debtDetails || snapshot.debtDetails.length === 0 ? (
              <div className="bg-white rounded-2xl border border-slate-200 p-8 text-center text-sm text-slate-500">
                Chưa có chi tiết công nợ. Hãy bấm <strong>&ldquo;Cập nhật công nợ ngay&rdquo;</strong> để kéo tất cả các sheet nhà cung cấp về.
              </div>
            ) : (
              <>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                  {snapshot.debtDetails.map((sup) => {
                    const isSelected = (selectedSupplier || snapshot.debtDetails?.[0]?.name) === sup.name;
                    return (
                      <button
                        key={sup.name}
                        type="button"
                        onClick={() => setSelectedSupplier(sup.name)}
                        className={`p-4 rounded-xl border text-left transition cursor-pointer ${
                          isSelected
                            ? 'bg-rose-50/60 border-rose-400 shadow-xs'
                            : 'bg-white border-slate-200 hover:border-slate-300'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-sm font-bold text-slate-900">{sup.name}</span>
                          <span className="text-[11px] px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 font-medium">
                            {sup.transactions.length} dòng
                          </span>
                        </div>
                        <div className={`text-lg font-bold mt-1 ${sup.balance > 0 ? 'text-rose-600' : 'text-emerald-600'}`}>
                          {formatVND(sup.balance)}
                        </div>
                        <div className="text-[11px] text-slate-500 mt-1">
                          Đã nhập: {formatCompactVND(sup.totalInvoiced)} • Đã trả: {formatCompactVND(sup.totalPaid)}
                        </div>
                      </button>
                    );
                  })}
                </div>

                {(() => {
                  const activeSupName = selectedSupplier || snapshot.debtDetails[0]?.name;
                  const sup = snapshot.debtDetails.find((s) => s.name === activeSupName) || snapshot.debtDetails[0];
                  if (!sup) return null;
                  return (
                    <div className="bg-white rounded-2xl border border-slate-200 overflow-hidden">
                      <div className="px-5 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
                        <div>
                          <h3 className="text-sm font-bold text-slate-900">Chi tiết công nợ: {sup.name}</h3>
                          {sup.paymentInfo && (
                            <p className="text-xs text-slate-500 mt-0.5">
                              Thông tin thanh toán: <strong>{sup.paymentInfo}</strong>
                            </p>
                          )}
                        </div>
                        <div className="text-sm font-bold text-rose-600">
                          Còn nợ: {formatVND(sup.balance)}
                        </div>
                      </div>
                      <div className="overflow-x-auto">
                        <table className="w-full text-xs text-left">
                          <thead className="bg-slate-50 text-slate-600 font-semibold border-b border-slate-200">
                            <tr>
                              <th className="px-4 py-3">Ngày</th>
                              <th className="px-4 py-3">Hóa đơn</th>
                              <th className="px-4 py-3">Diễn giải</th>
                              <th className="px-4 py-3 text-right">Số tiền</th>
                              <th className="px-4 py-3 text-right">Cần thanh toán</th>
                              <th className="px-4 py-3 text-right">Đã thanh toán</th>
                              <th className="px-4 py-3">Ghi chú</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100">
                            {sup.transactions.map((t, idx) => (
                              <tr key={`${sup.name}-${idx}`} className="hover:bg-slate-50">
                                <td className="px-4 py-2.5 text-slate-700 whitespace-nowrap">{t.date || '—'}</td>
                                <td className="px-4 py-2.5 text-slate-600">{t.invoice || '—'}</td>
                                <td className="px-4 py-2.5 text-slate-800 font-medium">{t.desc || '—'}</td>
                                <td className="px-4 py-2.5 text-right">{t.amount ? formatVND(t.amount) : '—'}</td>
                                <td className={`px-4 py-2.5 text-right font-semibold ${t.needPay < 0 ? 'text-emerald-600' : 'text-slate-900'}`}>
                                  {t.needPay ? formatVND(t.needPay) : '—'}
                                </td>
                                <td className="px-4 py-2.5 text-right text-emerald-700">
                                  {t.paid ? formatVND(t.paid) : '—'}
                                </td>
                                <td className="px-4 py-2.5 text-slate-500">{t.note || ''}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  );
                })()}
              </>
            )}
          </div>
        )}

        {activeTab === 'products' && (() => {
          const { products, months, sourceLabel } = productAnalytics;
          const mTotals = months.reduce(
            (acc, m) => {
              acc.gross += m.gross;
              acc.discount += m.discount;
              acc.net += m.net;
              acc.profit += m.profit;
              acc.returned += m.returned;
              acc.uncollected += m.uncollected;
              return acc;
            },
            { gross: 0, discount: 0, net: 0, profit: 0, returned: 0, uncollected: 0 }
          );
          const avgDiscountPct = mTotals.gross > 0 ? (mTotals.discount / mTotals.gross) * 100 : 0;
          const avgMarginPct = mTotals.net > 0 ? (mTotals.profit / mTotals.net) * 100 : 0;

          const topRev = [...products].sort((a, b) => b.net - a.net).slice(0, 15);
          const topProfit = [...products].sort((a, b) => b.profit - a.profit).slice(0, 15);
          const deepDiscounts = products
            .filter((p) => p.discountRate >= 0.2 || (p.margin > 0 && p.margin < 0.4))
            .sort((a, b) => b.discount - a.discount)
            .slice(0, 30);

          const activeProductList =
            productView === 'top_rev' ? topRev : productView === 'top_profit' ? topProfit : deepDiscounts;

          const handleUploadAnalytics = async (kind: 'products' | 'months', file: File) => {
            setBusyAction(`upload_${kind}`);
            setBanner(null);
            try {
              const buf = await file.arrayBuffer();
              const bytes = new Uint8Array(buf);
              let bin = '';
              for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
              const contentBase64 = btoa(bin);
              const res = await callApi('/api/upload-product-analytics', 'POST', {
                kind,
                filename: file.name,
                contentBase64,
              });
              const token = await auth.currentUser?.getIdToken();
              if (token) {
                const refreshed = await fetch('/api/product-analytics', {
                  headers: { Authorization: `Bearer ${token}` },
                }).then((r) => r.json());
                setProductAnalytics({
                  products: refreshed.products || [],
                  months: refreshed.months || [],
                  sourceLabel: refreshed.sourceLabel || file.name,
                });
              }
              setBanner({
                type: 'success',
                text: `Đã cập nhật ${file.name} (${res.count} dòng). Hãy bấm "Đồng bộ ngay" để tính lại Giá vốn Tồn kho Q1/Q5!`,
              });
            } catch (err) {
              setBanner({
                type: 'error',
                text: err instanceof Error ? err.message : 'Lỗi đọc file Excel.',
              });
            } finally {
              setBusyAction(null);
            }
          };

          return (
            <div className="space-y-6">
              {/* Upload bar */}
              <div className="bg-white rounded-2xl border border-slate-200 p-4 flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-sm font-bold text-slate-900">Phân tích Sản phẩm, Giảm giá &amp; Biên lợi nhuận</h2>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Nguồn hiện tại: <strong>{sourceLabel || 'Chưa có dữ liệu'}</strong> • Tự động dùng làm bảng Giá vốn từng SKU cho Tồn kho Q1 &amp; Q5
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <label className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-indigo-600 text-white hover:bg-indigo-700 flex items-center gap-1.5 cursor-pointer">
                    <FileSpreadsheet className="w-3.5 h-3.5" />
                    {busyAction === 'upload_products' ? 'Đang nạp...' : 'Upload Theo Sản Phẩm (.xlsx)'}
                    <input
                      type="file"
                      accept=".xlsx,.xls"
                      className="hidden"
                      disabled={busyAction !== null}
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        e.target.value = '';
                        if (f) handleUploadAnalytics('products', f);
                      }}
                    />
                  </label>
                  <label className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-emerald-600 text-white hover:bg-emerald-700 flex items-center gap-1.5 cursor-pointer">
                    <FileSpreadsheet className="w-3.5 h-3.5" />
                    {busyAction === 'upload_months' ? 'Đang nạp...' : 'Upload Doanh thu tháng (.xlsx)'}
                    <input
                      type="file"
                      accept=".xlsx,.xls"
                      className="hidden"
                      disabled={busyAction !== null}
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        e.target.value = '';
                        if (f) handleUploadAnalytics('months', f);
                      }}
                    />
                  </label>
                </div>
              </div>

              {/* Monthly Discount & Margin KPIs */}
              {months.length > 0 && (
                <>
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                    <div className="bg-white p-4 rounded-xl border border-slate-200">
                      <div className="text-xs font-medium text-slate-500">Doanh thu gộp ({months.length} tháng)</div>
                      <div className="text-xl font-bold text-slate-900 mt-1">{formatVND(mTotals.gross)}</div>
                      <div className="text-xs text-slate-500 mt-1">Thuần: {formatVND(mTotals.net)}</div>
                    </div>
                    <div className="bg-white p-4 rounded-xl border border-slate-200">
                      <div className="text-xs font-medium text-slate-500">Tổng Chiết khấu / Giảm giá</div>
                      <div className="text-xl font-bold text-amber-600 mt-1">{formatVND(mTotals.discount)}</div>
                      <div className="text-xs text-slate-500 mt-1">Chiếm {avgDiscountPct.toFixed(1)}% doanh thu gộp</div>
                    </div>
                    <div className="bg-white p-4 rounded-xl border border-slate-200">
                      <div className="text-xs font-medium text-slate-500">Lợi nhuận gộp (theo SP)</div>
                      <div className="text-xl font-bold text-emerald-600 mt-1">{formatVND(mTotals.profit)}</div>
                      <div className="text-xs text-slate-500 mt-1">Biên lợi nhuận gộp: {avgMarginPct.toFixed(1)}%</div>
                    </div>
                    <div className="bg-white p-4 rounded-xl border border-slate-200">
                      <div className="text-xs font-medium text-slate-500">Hoàn trả &amp; Chưa thu tiền</div>
                      <div className="text-xl font-bold text-rose-600 mt-1">{formatVND(mTotals.uncollected)}</div>
                      <div className="text-xs text-slate-500 mt-1">Hoàn trả: {formatVND(mTotals.returned)}</div>
                    </div>
                  </div>

                  {/* Monthly Charts */}
                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                    <div className="bg-white p-5 rounded-2xl border border-slate-200">
                      <h3 className="text-sm font-bold text-slate-900 mb-4">
                        Doanh thu gộp vs Giảm giá vs Doanh thu thuần theo tháng
                      </h3>
                      <div className="h-72">
                        <ResponsiveContainer width="100%" height="100%">
                          <BarChart data={months}>
                            <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                            <XAxis dataKey="period" tick={{ fontSize: 11 }} />
                            <YAxis tickFormatter={formatCompactVND} tick={{ fontSize: 11 }} />
                            <Tooltip formatter={(v: number) => formatVND(v)} />
                            <Legend />
                            <Bar dataKey="gross" name="Doanh thu gộp" fill="#94a3b8" radius={[4, 4, 0, 0]} />
                            <Bar dataKey="net" name="Doanh thu thuần" fill="#4f46e5" radius={[4, 4, 0, 0]} />
                            <Bar dataKey="discount" name="Giảm giá" fill="#f59e0b" radius={[4, 4, 0, 0]} />
                          </BarChart>
                        </ResponsiveContainer>
                      </div>
                    </div>

                    <div className="bg-white p-5 rounded-2xl border border-slate-200">
                      <h3 className="text-sm font-bold text-slate-900 mb-4">
                        Biên lợi nhuận gộp (%) &amp; Tỷ lệ giảm giá (%) theo tháng
                      </h3>
                      <div className="h-72">
                        <ResponsiveContainer width="100%" height="100%">
                          <AreaChart
                            data={months.map((m) => ({
                              ...m,
                              marginPct: Number((m.margin * 100).toFixed(1)),
                              discountPct: Number((m.discountRate * 100).toFixed(1)),
                            }))}
                          >
                            <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                            <XAxis dataKey="period" tick={{ fontSize: 11 }} />
                            <YAxis unit="%" tick={{ fontSize: 11 }} />
                            <Tooltip formatter={(v: number) => `${v}%`} />
                            <Legend />
                            <Area
                              type="monotone"
                              dataKey="marginPct"
                              name="Biên lợi nhuận (%)"
                              stroke="#10b981"
                              fill="#ecfdf5"
                              strokeWidth={2}
                            />
                            <Area
                              type="monotone"
                              dataKey="discountPct"
                              name="Tỷ lệ giảm giá (%)"
                              stroke="#f59e0b"
                              fill="#fffbeb"
                              strokeWidth={2}
                            />
                          </AreaChart>
                        </ResponsiveContainer>
                      </div>
                    </div>
                  </div>
                </>
              )}

              {/* Top Products & Deep Discount Alerts */}
              {products.length > 0 && (
                <div className="bg-white rounded-2xl border border-slate-200 overflow-hidden">
                  <div className="px-5 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        onClick={() => setProductView('top_rev')}
                        className={`px-3 py-1.5 rounded-lg text-xs font-semibold cursor-pointer ${
                          productView === 'top_rev' ? 'bg-indigo-600 text-white' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                        }`}
                      >
                        Top 15 Doanh thu cao nhất
                      </button>
                      <button
                        onClick={() => setProductView('top_profit')}
                        className={`px-3 py-1.5 rounded-lg text-xs font-semibold cursor-pointer ${
                          productView === 'top_profit' ? 'bg-emerald-600 text-white' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                        }`}
                      >
                        Top 15 Lợi nhuận cao nhất
                      </button>
                      <button
                        onClick={() => setProductView('deep_discount')}
                        className={`px-3 py-1.5 rounded-lg text-xs font-semibold cursor-pointer ${
                          productView === 'deep_discount' ? 'bg-amber-600 text-white' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                        }`}
                      >
                        Cảnh báo giảm giá sâu ({deepDiscounts.length} SP)
                      </button>
                    </div>
                    <span className="text-xs text-slate-500">Tổng {products.length} dòng sản phẩm/biến thể</span>
                  </div>

                  <div className="overflow-x-auto">
                    <table className="w-full text-xs text-left">
                      <thead className="bg-slate-50 text-slate-600 font-semibold border-b border-slate-200">
                        <tr>
                          <th className="px-4 py-3">Sản phẩm</th>
                          <th className="px-4 py-3">Biến thể</th>
                          <th className="px-4 py-3 text-right">SL bán</th>
                          <th className="px-4 py-3 text-right">Doanh thu thuần</th>
                          <th className="px-4 py-3 text-right">Giảm giá</th>
                          <th className="px-4 py-3 text-right">Giá vốn/SP</th>
                          <th className="px-4 py-3 text-right">Lợi nhuận</th>
                          <th className="px-4 py-3 text-right">% LN</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {activeProductList.map((p, idx) => (
                          <tr key={`${p.name}-${p.variant}-${idx}`} className="hover:bg-slate-50">
                            <td className="px-4 py-2.5 font-medium text-slate-900 max-w-xs truncate" title={p.name}>
                              {p.name}
                            </td>
                            <td className="px-4 py-2.5 text-slate-500 max-w-[160px] truncate" title={p.variant}>
                              {p.variant || '—'}
                            </td>
                            <td className="px-4 py-2.5 text-right">{p.qty}</td>
                            <td className="px-4 py-2.5 text-right font-semibold text-slate-900">{formatVND(p.net)}</td>
                            <td className="px-4 py-2.5 text-right text-amber-700">
                              {p.discount > 0 ? `${formatVND(p.discount)} (${(p.discountRate * 100).toFixed(0)}%)` : '—'}
                            </td>
                            <td className="px-4 py-2.5 text-right text-slate-600">{formatVND(p.unitCost)}</td>
                            <td className={`px-4 py-2.5 text-right font-bold ${p.profit >= 0 ? 'text-emerald-600' : 'text-rose-600'}`}>
                              {formatVND(p.profit)}
                            </td>
                            <td className={`px-4 py-2.5 text-right font-semibold ${p.margin < 0.4 ? 'text-rose-600' : 'text-slate-700'}`}>
                              {(p.margin * 100).toFixed(1)}%
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {/* Bản đồ Mua chéo (Cross-Sell / Upsell Matrix) */}
              {(() => {
                type CrossSellItem = { from: string; to: string; count: number; baseCount: number; rate: number };
                const cs = (snapshot?.haravanSummary as {
                  crossSell?: {
                    categoryTotals: Array<{ name: string; bills: number }>;
                    sameBillTop: CrossSellItem[];
                    nextVisitTop: CrossSellItem[];
                  };
                } | undefined)?.crossSell;

                if (!cs) {
                  return (
                    <div className="bg-white rounded-2xl border border-slate-200 p-6 text-center text-xs text-slate-500">
                      Chưa có dữ liệu <strong>Bản đồ Mua chéo (Cross-Sell)</strong>. Hãy bấm <strong>&ldquo;Đồng bộ ngay&rdquo;</strong> để tính toán từ đơn hàng Haravan 2026.
                    </div>
                  );
                }

                const chartPairs = cs.sameBillTop.slice(0, 8).map((x) => ({
                  pair: `${x.from} + ${x.to}`,
                  count: x.count,
                  rate: x.rate,
                }));

                return (
                  <div className="space-y-6">
                    <div className="bg-white rounded-2xl border border-slate-200 p-5">
                      <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
                        <div>
                          <h3 className="text-sm font-bold text-slate-900">
                            Bản đồ Mua chéo (Cross-Sell / Combo tại quầy — Haravan 2026)
                          </h3>
                          <p className="text-xs text-slate-500 mt-0.5">
                            Top các cặp sản phẩm khách hay mua kèm trong cùng 1 bill (thiết kế Combo / kịch bản upsell tại quầy để kéo AOV)
                          </p>
                        </div>
                        <button
                          onClick={handleSyncNow}
                          disabled={busyAction !== null}
                          className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
                        >
                          <RefreshCw className={`w-3.5 h-3.5 ${busyAction === 'sync' ? 'animate-spin' : ''}`} />
                          Cập nhật
                        </button>
                      </div>
                      {chartPairs.length > 0 && (
                        <div className="h-64">
                          <ResponsiveContainer width="100%" height="100%">
                            <BarChart data={chartPairs} layout="vertical" margin={{ left: 20, right: 24 }}>
                              <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                              <XAxis type="number" tick={{ fontSize: 11 }} />
                              <YAxis type="category" dataKey="pair" width={210} tick={{ fontSize: 11 }} />
                              <Tooltip
                                formatter={(v: number, _name: string, props: { payload?: { rate?: number } }) => [
                                  `${v} bill (${props?.payload?.rate ?? 0}%)`,
                                  'Số bill mua kèm',
                                ]}
                              />
                              <Bar dataKey="count" name="Số bill mua kèm" fill="#6366f1" radius={[0, 6, 6, 0]} />
                            </BarChart>
                          </ResponsiveContainer>
                        </div>
                      )}
                    </div>

                    <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                      <div className="bg-white rounded-2xl border border-slate-200 overflow-hidden">
                        <div className="px-5 py-3.5 border-b border-slate-200">
                          <h4 className="text-sm font-bold text-slate-900">1. Mua kèm CÙNG 1 BILL (Upsell tại quầy)</h4>
                        </div>
                        <div className="overflow-x-auto max-h-80">
                          <table className="w-full text-xs text-left">
                            <thead className="bg-slate-50 text-slate-600 font-semibold border-b border-slate-200">
                              <tr>
                                <th className="px-4 py-2.5">Khách mua (A)</th>
                                <th className="px-4 py-2.5">Mua kèm (B)</th>
                                <th className="px-4 py-2.5 text-right">Số bill</th>
                                <th className="px-4 py-2.5 text-right">Tỷ lệ %</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-100">
                              {cs.sameBillTop.map((x, idx) => (
                                <tr key={`${x.from}-${x.to}-${idx}`} className="hover:bg-slate-50">
                                  <td className="px-4 py-2 font-medium text-slate-900">{x.from}</td>
                                  <td className="px-4 py-2 text-indigo-700 font-medium">{x.to}</td>
                                  <td className="px-4 py-2 text-right">{x.count}/{x.baseCount}</td>
                                  <td className="px-4 py-2 text-right font-bold text-emerald-600">{x.rate.toFixed(1)}%</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </div>

                      <div className="bg-white rounded-2xl border border-slate-200 overflow-hidden">
                        <div className="px-5 py-3.5 border-b border-slate-200">
                          <h4 className="text-sm font-bold text-slate-900">2. Mua chéo KHI QUAY LẠI (Đơn sau)</h4>
                        </div>
                        <div className="overflow-x-auto max-h-80">
                          <table className="w-full text-xs text-left">
                            <thead className="bg-slate-50 text-slate-600 font-semibold border-b border-slate-200">
                              <tr>
                                <th className="px-4 py-2.5">Đơn đầu mua (A)</th>
                                <th className="px-4 py-2.5">Quay lại mua (B)</th>
                                <th className="px-4 py-2.5 text-right">Số khách</th>
                                <th className="px-4 py-2.5 text-right">Tỷ lệ %</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-100">
                              {cs.nextVisitTop.map((x, idx) => (
                                <tr key={`${x.from}-${x.to}-${idx}`} className="hover:bg-slate-50">
                                  <td className="px-4 py-2 font-medium text-slate-900">{x.from}</td>
                                  <td className="px-4 py-2 text-sky-700 font-medium">{x.to}</td>
                                  <td className="px-4 py-2 text-right">{x.count}/{x.baseCount}</td>
                                  <td className="px-4 py-2 text-right font-bold text-indigo-600">{x.rate.toFixed(1)}%</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })()}
            </div>
          );
        })()}

        {activeTab === 'connections' && (
          <div className="space-y-6">
            <div className="bg-indigo-50 border border-indigo-200 rounded-2xl p-4 flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-bold text-indigo-950">Lịch làm mới dữ liệu tự động: Mỗi ngày lúc 00:00</h2>
                <p className="text-xs text-indigo-700 mt-0.5">
                  Nhập thông tin kết nối bên dưới rồi bấm <strong>Đồng bộ ngay</strong> ở góc trên để kéo dữ liệu thực tế về hệ thống.
                </p>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
              {SOURCE_DEFINITIONS.map((def) => {
                const conn = connections[def.source];
                const f = formState[def.source] || {
                  accountRef: conn?.accountRef || '',
                  token: '',
                  enabled: conn?.enabled ?? true,
                };
                const statusBadge =
                  conn?.status === 'connected'
                    ? 'bg-emerald-100 text-emerald-800'
                    : conn?.status === 'error'
                      ? 'bg-rose-100 text-rose-800'
                      : 'bg-slate-100 text-slate-600';
                const statusLabel =
                  conn?.status === 'connected'
                    ? 'Đã kết nối'
                    : conn?.status === 'error'
                      ? 'Lỗi kết nối'
                      : 'Chưa cấu hình';

                return (
                  <div key={def.source} className="bg-white rounded-2xl border border-slate-200 p-5 space-y-4">
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <h3 className="text-sm font-bold text-slate-900">{def.title}</h3>
                        <p className="text-xs text-slate-500 mt-0.5">{def.description}</p>
                      </div>
                      <span className={`px-2.5 py-1 rounded-full text-xs font-semibold shrink-0 ${statusBadge}`}>
                        {statusLabel}
                      </span>
                    </div>

                    {conn?.lastError && (
                      <div className="text-xs text-rose-700 bg-rose-50 border border-rose-200 p-2.5 rounded-lg">
                        {conn.lastError}
                      </div>
                    )}

                    <div className="space-y-3">
                      <div>
                        <label className="block text-xs font-semibold text-slate-700 mb-1">{def.accountLabel}</label>
                        <input
                          type="text"
                          value={f.accountRef}
                          onChange={(e) =>
                            setFormState((prev) => ({
                              ...prev,
                              [def.source]: { ...f, accountRef: e.target.value },
                            }))
                          }
                          placeholder={def.accountPlaceholder}
                          className="w-full px-3 py-2 rounded-lg border border-slate-200 text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500"
                        />
                      </div>

                      {def.needsToken && (
                        <div>
                          <label className="block text-xs font-semibold text-slate-700 mb-1">
                            {def.tokenLabel}{' '}
                            {conn?.hasSecret && (
                              <span className="text-emerald-600 font-normal">(Đã lưu token bảo mật)</span>
                            )}
                          </label>
                          <input
                            type="password"
                            value={f.token}
                            onChange={(e) =>
                              setFormState((prev) => ({
                                ...prev,
                                [def.source]: { ...f, token: e.target.value },
                              }))
                            }
                            placeholder={conn?.hasSecret ? 'Để trống nếu giữ nguyên token cũ...' : def.tokenPlaceholder}
                            className="w-full px-3 py-2 rounded-lg border border-slate-200 text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500"
                          />
                        </div>
                      )}

                      <div className="text-xs text-slate-500 bg-slate-50 p-2.5 rounded-lg border border-slate-100">
                        <strong>Hướng dẫn:</strong> {def.guide}
                      </div>
                    </div>

                    <div className="flex items-center justify-between pt-2 border-t border-slate-100">
                      <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={f.enabled}
                          onChange={(e) =>
                            setFormState((prev) => ({
                              ...prev,
                              [def.source]: { ...f, enabled: e.target.checked },
                            }))
                          }
                          className="rounded border-slate-300"
                        />
                        Bật đồng bộ tự động
                      </label>

                      <div className="flex items-center gap-2">
                        {conn?.status === 'connected' && (
                          <button
                            onClick={() => handleDeleteConnection(def.source)}
                            disabled={busyAction !== null}
                            className="px-3 py-1.5 rounded-lg border border-slate-200 text-xs font-semibold text-rose-600 hover:bg-rose-50 cursor-pointer"
                          >
                            Ngắt
                          </button>
                        )}
                        <button
                          onClick={() => handleSaveConnection(def.source)}
                          disabled={busyAction !== null}
                          className="px-3.5 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold cursor-pointer"
                        >
                          {busyAction === `save_${def.source}` ? 'Đang lưu...' : 'Lưu kết nối'}
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Sync Logs */}
            <div className="bg-white rounded-2xl border border-slate-200 overflow-hidden">
              <div className="px-5 py-4 border-b border-slate-200">
                <h3 className="text-sm font-bold text-slate-900">Lịch sử đồng bộ gần đây</h3>
              </div>
              {syncLogs.length === 0 ? (
                <div className="p-6 text-xs text-slate-500 text-center">Chưa có lịch sử đồng bộ nào.</div>
              ) : (
                <div className="divide-y divide-slate-100">
                  {syncLogs.map((log) => (
                    <div key={log.id} className="px-5 py-3 flex items-center justify-between gap-4 text-xs">
                      <div>
                        <span className="font-semibold text-slate-900">{log.message}</span>
                        <div className="text-slate-500 mt-0.5">
                          {new Date(log.createdAt).toLocaleString('vi-VN')} • Nguồn kích hoạt: {log.triggeredBy}
                        </div>
                      </div>
                      <span className="px-2 py-0.5 rounded bg-slate-100 text-slate-700 font-medium shrink-0">
                        {log.recordsUpdated} ngày
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
