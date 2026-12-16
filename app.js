(() => {
  'use strict';

  const STATE_KEY = 'calorie_tracker_v1_state';
  const API_KEY_STORAGE = 'calorie_tracker_v1_api_key';
  const GH_TOKEN_STORAGE = 'calorie_tracker_v1_github_token';
  const GH_GIST_STORAGE = 'calorie_tracker_v1_gist_id';
  const GH_LAST_SYNC_STORAGE = 'calorie_tracker_v1_last_sync';
  const GIST_FILENAME = 'calorie_tracker_sync.json';
  const CORRUPT_BACKUP_KEY = 'calorie_tracker_v1_corrupt_backup';
  const IDB_NAME = 'calorie_tracker_photos_v1';
  const IDB_STORE = 'photos';
  const CATEGORIES = ['早餐', '午餐', '晚餐', '點心'];
  const PLACEHOLDER_NAMES = new Set(['早餐', '午餐', '晚餐', '點心', '點心／跑後']);
  const MULT_SUFFIX_RE = /\s*\(×(0\.5|1\.5|2)\)$/;
  const GEMINI_MODEL = 'gemini-3-flash-preview';
  const GEMINI_ENDPOINT = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;

  // -------------------- 全域狀態 --------------------
  let appState = createEmptyState();
  let selectedDate = getTodayISO();
  let activeTab = 'tab-today';
  let favMultiplier = 1;
  let favTargetCategory = '__auto__';
  let favSearchQuery = '';
  let isReadOnlyMode = false;
  let isStorageBlocked = false;
  let corruptRawString = '';

  // AI 狀態
  let pendingPhotoDataUrl = '';
  let previewPhotoDataUrl = '';
  let previewItems = [];
  let isAiBusy = false;
  let isAiConfirmSaving = false;
  let aiAbortController = null;
  let aiAbortReason = '';

  // 照片 IndexedDB 與明細 / 彈窗狀態
  let photoDbPromise = null;
  let mealThumbUrls = [];
  let mealRenderToken = 0;
  let modalPhotoToken = 0;
  let photoAction = 'keep'; // 'keep' | 'replace' | 'remove'
  let pendingModalBlob = null;
  let modalPreviewUrl = '';
  let isMealSaving = false;

  // 每日進食評語與三日趨勢 AI 狀態
  let isNoteAiBusy = false;
  let noteAiAbortController = null;
  let noteAiAbortReason = '';
  let isTrendAiBusy = false;
  let trendAiAbortController = null;
  let trendAiAbortReason = '';

  // Chart / Card / Modal 暫存
  let trendChartInstance = null;
  let currentCardBlobUrl = '';
  let currentCardFile = null;
  let editingMealCtx = null; // { dateISO, id } | null
  let editingFavName = null; // string | null
  let confirmResolver = null;
  let toastTimer = null;
  let swWaitingWorker = null;
  let userRequestedUpdate = false;
  let swRefreshing = false;

  // -------------------- 基礎工具函式 --------------------
  function getTodayISO() {
    const now = new Date();
    return formatLocalYMD(now.getFullYear(), now.getMonth() + 1, now.getDate());
  }

  function formatLocalYMD(y, m, d) {
    return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  }

  function isValidDateISO(str) {
    if (typeof str !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
    const [y, m, d] = str.split('-').map(Number);
    const dt = new Date(y, m - 1, d);
    return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
  }

  function shiftDateISO(dateISO, deltaDays) {
    const [y, m, d] = dateISO.split('-').map(Number);
    const dt = new Date(y, m - 1, d + deltaDays);
    return formatLocalYMD(dt.getFullYear(), dt.getMonth() + 1, dt.getDate());
  }

  function formatShortMD(dateISO) {
    const [, m, d] = dateISO.split('-');
    return `${Number(m)}/${Number(d)}`;
  }

  function roundInt(n) {
    return Math.max(0, Math.round(Number(n) || 0));
  }

  function round1(n) {
    return Math.max(0, Math.round((Number(n) || 0) * 10) / 10);
  }

  function formatInt(n) {
    return Math.round(Number(n) || 0).toLocaleString('en-US');
  }

  function format1(n) {
    return (Math.round((Number(n) || 0) * 10) / 10).toFixed(1);
  }

  function generateUUID() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      const v = c === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }

  function isPlainObject(val) {
    return val !== null && typeof val === 'object' && !Array.isArray(val);
  }

  function parseStrictNonNeg(val) {
    if (typeof val === 'number') {
      return Number.isFinite(val) ? Math.max(0, val) : null;
    }
    if (typeof val === 'string') {
      const s = val.trim();
      if (!s || !/^-?\d+(\.\d+)?$/.test(s)) return null;
      const n = Number(s);
      return Number.isFinite(n) ? Math.max(0, n) : null;
    }
    return null;
  }

  function parseUserNumericInput(rawStr, allowDecimal) {
    const s = String(rawStr ?? '').trim();
    if (s === '') return { ok: true, value: 0 };
    const re = allowDecimal ? /^\d+(\.\d+)?$/ : /^\d+$/;
    if (!re.test(s)) return { ok: false, value: 0 };
    const n = Number(s);
    if (!Number.isFinite(n) || n < 0) return { ok: false, value: 0 };
    return { ok: true, value: allowDecimal ? round1(n) : roundInt(n) };
  }

  function sanitizeApiKey(raw) {
    return String(raw ?? '').replace(/[\r\n\s]+/g, '');
  }

  function isValidAsciiKey(key) {
    return /^[\x21-\x7E]+$/.test(key);
  }

  function stripMultSuffix(name) {
    return String(name ?? '').trim().replace(MULT_SUFFIX_RE, '').trim();
  }

  function showToast(message, type = 'info') {
    const container = document.getElementById('toast-container');
    container.textContent = '';
    const el = document.createElement('div');
    el.className = type === 'error' ? 'toast toast-error' : 'toast';
    el.textContent = message;
    container.appendChild(el);
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      container.textContent = '';
      toastTimer = null;
    }, 2500);
  }

  // -------------------- localStorage 安全操作 --------------------
  function safeGetItem(key) {
    try {
      return { ok: true, value: localStorage.getItem(key) };
    } catch {
      return { ok: false, value: null };
    }
  }

  function safeSetItem(key, val) {
    try {
      localStorage.setItem(key, val);
      return true;
    } catch {
      return false;
    }
  }

  function safeRemoveItem(key) {
    try {
      localStorage.removeItem(key);
      return true;
    } catch {
      return false;
    }
  }

  // -------------------- IndexedDB 照片儲存（含重連與降級） --------------------
  function openPhotoDB() {
    if (typeof indexedDB === 'undefined') return Promise.resolve(null);
    if (photoDbPromise) return photoDbPromise;
    photoDbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open(IDB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(IDB_STORE)) {
            db.createObjectStore(IDB_STORE, { keyPath: 'mealId' });
          }
        };
        req.onsuccess = () => {
          const db = req.result;
          db.onclose = () => { photoDbPromise = null; };
          db.onversionchange = () => {
            try { db.close(); } catch {}
            photoDbPromise = null;
          };
          resolve(db);
        };
        req.onerror = () => {
          photoDbPromise = null;
          resolve(null);
        };
        req.onblocked = () => {
          photoDbPromise = null;
          resolve(null);
        };
      } catch {
        photoDbPromise = null;
        resolve(null);
      }
    });
    return photoDbPromise;
  }

  async function runPhotoTx(mode, executor, retried = false) {
    const db = await openPhotoDB();
    if (!db) return { ok: false, result: null };
    try {
      return await new Promise((resolve) => {
        let tx;
        try {
          tx = db.transaction(IDB_STORE, mode);
        } catch (err) {
          resolve({ ok: false, invalidState: err && err.name === 'InvalidStateError', result: null });
          return;
        }
        let txResult = null;
        tx.oncomplete = () => resolve({ ok: true, result: txResult });
        tx.onabort = () => resolve({ ok: false, result: null });
        tx.onerror = () => resolve({ ok: false, result: null });
        try {
          executor(tx.objectStore(IDB_STORE), (v) => { txResult = v; });
        } catch {
          resolve({ ok: false, result: null });
        }
      }).then((res) => {
        if (!res.ok && res.invalidState && !retried) {
          photoDbPromise = null;
          return runPhotoTx(mode, executor, true);
        }
        return res;
      });
    } catch {
      photoDbPromise = null;
      return { ok: false, result: null };
    }
  }

  function idbPutPhoto(mealId, blob) {
    return runPhotoTx('readwrite', (store) => {
      store.put({ mealId, blob, updatedAt: Date.now() });
    });
  }

  async function idbGetPhoto(mealId) {
    const res = await runPhotoTx('readonly', (store, setResult) => {
      const req = store.get(mealId);
      req.onsuccess = () => setResult(req.result ? req.result.blob : null);
    });
    return res.ok ? res.result : null;
  }

  async function idbGetManyPhotos(mealIds) {
    const map = new Map();
    if (!mealIds.length) return map;
    const res = await runPhotoTx('readonly', (store, setResult) => {
      const localMap = new Map();
      for (const id of mealIds) {
        const req = store.get(id);
        req.onsuccess = () => {
          if (req.result && req.result.blob) localMap.set(id, req.result.blob);
        };
      }
      setResult(localMap);
    });
    return res.ok && res.result ? res.result : map;
  }

  function idbDeletePhoto(mealId) {
    return runPhotoTx('readwrite', (store) => {
      store.delete(mealId);
    });
  }

  function idbClearAllPhotos() {
    return runPhotoTx('readwrite', (store) => {
      store.clear();
    });
  }

  async function cleanupOrphanPhotos() {
    if (isReadOnlyMode || isStorageBlocked) return;
    const validIds = new Set();
    for (const list of Object.values(appState.recordsByDate || {})) {
      for (const item of list) {
        if (item && item.hasPhoto === true && item.id) validIds.add(item.id);
      }
    }
    const keysRes = await runPhotoTx('readonly', (store, setResult) => {
      const req = store.getAllKeys();
      req.onsuccess = () => setResult(req.result || []);
    });
    if (!keysRes.ok || !Array.isArray(keysRes.result)) return;
    const orphans = keysRes.result.filter((k) => !validIds.has(k));
    if (orphans.length === 0) return;
    await runPhotoTx('readwrite', (store) => {
      for (const k of orphans) store.delete(k);
    });
  }

  function getApiKey() {
    const res = safeGetItem(API_KEY_STORAGE);
    if (!res.ok || !res.value) return '';
    return sanitizeApiKey(res.value);
  }

  // -------------------- 預設狀態與白名單正規化 --------------------
  function createDefaultGoals() {
    return {
      useDynamicLimit: true,
      bmr: 1210,
      deficit: 300,
      calMin: 1350,
      calMax: 1450,
      proMin: 75,
      proMax: 105,
      carbTarget: 160,
      fatTarget: 85
    };
  }

  function createEmptyState() {
    return {
      initialized: true,
      updatedAt: Date.now(),
      goals: createDefaultGoals(),
      activeKcalByDate: {},
      recordsByDate: {},
      favorites: [],
      hiddenFavorites: [],
      deletedIds: {},
      notesByDate: {},
      trendNotesByDate: {}
    };
  }

  function normalizeCategory(cat) {
    if (cat === '點心／跑後') return '點心';
    if (cat === '有氧消耗') return '__cardio__';
    if (CATEGORIES.includes(cat)) return cat;
    return '點心';
  }

  function normalizeGoals(rawGoals, fallbackGoals = createDefaultGoals()) {
    if (!isPlainObject(rawGoals)) return { ...fallbackGoals };
    const def = fallbackGoals;

    const useDynamicLimit = typeof rawGoals.useDynamicLimit === 'boolean'
      ? rawGoals.useDynamicLimit
      : def.useDynamicLimit;

    const pickInt = (val, min, fb) => {
      const n = parseStrictNonNeg(val);
      if (n === null) return fb;
      return Math.max(min, Math.round(n));
    };

    const bmr = pickInt(rawGoals.bmr, 800, def.bmr);
    const deficit = pickInt(rawGoals.deficit, 0, def.deficit);
    const calMin = pickInt(rawGoals.calMin, 700, def.calMin);
    const calMax = Math.max(calMin, pickInt(rawGoals.calMax, 700, def.calMax));
    const proMin = pickInt(rawGoals.proMin, 1, def.proMin);
    const proMax = Math.max(proMin, pickInt(rawGoals.proMax, 1, def.proMax));
    const carbTarget = pickInt(rawGoals.carbTarget, 1, def.carbTarget);
    const fatTarget = pickInt(rawGoals.fatTarget, 1, def.fatTarget);

    return { useDynamicLimit, bmr, deficit, calMin, calMax, proMin, proMax, carbTarget, fatTarget };
  }

  function normalizeStateData(raw, currentState, isImport = false) {
    if (!isPlainObject(raw) || !isPlainObject(raw.recordsByDate)) {
      return { ok: false, error: 'JSON 格式錯誤：缺少有效的 recordsByDate 物件' };
    }

    let skippedBadDays = 0;
    let skippedBadItems = 0;
    let excludedCardio = 0;
    let fixedNutrientFields = 0;
    const usedIds = new Set();

    const cleanRecordsByDate = {};
    for (const [dateKey, list] of Object.entries(raw.recordsByDate)) {
      if (!isValidDateISO(dateKey) || !Array.isArray(list)) {
        skippedBadDays++;
        continue;
      }
      const cleanedList = [];
      for (const item of list) {
        if (!isPlainObject(item) || typeof item.name !== 'string' || !item.name.trim()) {
          skippedBadItems++;
          continue;
        }
        const cat = normalizeCategory(item.category);
        if (cat === '__cardio__') {
          excludedCardio++;
          continue;
        }

        let id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : generateUUID();
        if (usedIds.has(id)) id = generateUUID();
        usedIds.add(id);

        const parseField = (v, isInt) => {
          const parsed = parseStrictNonNeg(v);
          if (parsed === null) {
            fixedNutrientFields++;
            return 0;
          }
          return isInt ? roundInt(parsed) : round1(parsed);
        };

        cleanedList.push({
          id,
          name: item.name.trim(),
          category: cat,
          kcal: parseField(item.kcal, true),
          pro: parseField(item.pro, false),
          carb: parseField(item.carb, false),
          fat: parseField(item.fat, false),
          hasPhoto: item.hasPhoto === true,
          updatedAt: parseStrictNonNeg(item.updatedAt) ?? 0
        });
      }
      if (cleanedList.length > 0) {
        cleanRecordsByDate[dateKey] = cleanedList;
      }
    }

    const cleanActive = {};
    if (isPlainObject(raw.activeKcalByDate)) {
      for (const [dateKey, val] of Object.entries(raw.activeKcalByDate)) {
        if (!isValidDateISO(dateKey)) continue;
        const n = parseStrictNonNeg(val);
        if (n !== null) cleanActive[dateKey] = roundInt(n);
      }
    }

    const goals = normalizeGoals(raw.goals, createDefaultGoals());

    // favorites 與 hiddenFavorites 對稱處理
    let favorites = currentState ? [...currentState.favorites] : [];
    let favFormatWarn = false;
    if (raw.favorites !== undefined) {
      if (Array.isArray(raw.favorites)) {
        const seenFavNames = new Set();
        const favIds = new Set();
        const nextFavs = [];
        for (const f of raw.favorites) {
          if (!isPlainObject(f) || typeof f.name !== 'string') continue;
          const cleanName = f.name.trim();
          if (!cleanName || PLACEHOLDER_NAMES.has(cleanName) || MULT_SUFFIX_RE.test(cleanName)) continue;
          if (seenFavNames.has(cleanName)) continue;
          seenFavNames.add(cleanName);

          let fid = typeof f.id === 'string' && f.id.trim() ? f.id.trim() : generateUUID();
          if (favIds.has(fid)) fid = generateUUID();
          favIds.add(fid);

          let cat = normalizeCategory(f.category);
          if (cat === '__cardio__') cat = '點心';

          const k = parseStrictNonNeg(f.kcal);
          const p = parseStrictNonNeg(f.pro);
          const c = parseStrictNonNeg(f.carb);
          const fa = parseStrictNonNeg(f.fat);
          nextFavs.push({
            id: fid,
            name: cleanName,
            category: cat,
            kcal: k === null ? 0 : roundInt(k),
            pro: p === null ? 0 : round1(p),
            carb: c === null ? 0 : round1(c),
            fat: fa === null ? 0 : round1(fa)
          });
        }
        favorites = nextFavs;
      } else if (isImport) {
        favFormatWarn = true;
      }
    }

    let hiddenFavorites = currentState ? [...currentState.hiddenFavorites] : [];
    if (raw.hiddenFavorites !== undefined) {
      if (Array.isArray(raw.hiddenFavorites)) {
        const set = new Set();
        for (const h of raw.hiddenFavorites) {
          if (typeof h === 'string' && h.trim()) {
            set.add(stripMultSuffix(h));
          }
        }
        hiddenFavorites = Array.from(set).filter(Boolean);
      } else if (isImport) {
        favFormatWarn = true;
      }
    }

    const cleanDeletedIds = {};
    if (isPlainObject(raw.deletedIds)) {
      const cutoff = Date.now() - 90 * 24 * 60 * 60 * 1000;
      for (const [did, ts] of Object.entries(raw.deletedIds)) {
        const n = parseStrictNonNeg(ts);
        if (did && n !== null && n >= cutoff) cleanDeletedIds[did] = roundInt(n);
      }
    }

    const cleanNotesByDate = {};
    if (isPlainObject(raw.notesByDate)) {
      for (const [dateKey, noteObj] of Object.entries(raw.notesByDate)) {
        if (!isValidDateISO(dateKey) || !isPlainObject(noteObj)) continue;
        if (typeof noteObj.text !== 'string') continue;
        const ts = parseStrictNonNeg(noteObj.updatedAt);
        cleanNotesByDate[dateKey] = {
          text: noteObj.text,
          updatedAt: ts === null ? 0 : roundInt(ts)
        };
      }
    }

    const cleanTrendNotesByDate = {};
    if (isPlainObject(raw.trendNotesByDate)) {
      for (const [dateKey, noteObj] of Object.entries(raw.trendNotesByDate)) {
        if (!isValidDateISO(dateKey) || !isPlainObject(noteObj)) continue;
        if (typeof noteObj.text !== 'string') continue;
        const ts = parseStrictNonNeg(noteObj.updatedAt);
        cleanTrendNotesByDate[dateKey] = {
          text: noteObj.text,
          updatedAt: ts === null ? 0 : roundInt(ts)
        };
      }
    }

    return {
      ok: true,
      state: {
        initialized: true,
        updatedAt: parseStrictNonNeg(raw.updatedAt) ?? Date.now(),
        goals,
        activeKcalByDate: cleanActive,
        recordsByDate: cleanRecordsByDate,
        favorites,
        hiddenFavorites,
        deletedIds: cleanDeletedIds,
        notesByDate: cleanNotesByDate,
        trendNotesByDate: cleanTrendNotesByDate
      },
      meta: { skippedBadDays, skippedBadItems, excludedCardio, fixedNutrientFields, favFormatWarn }
    };
  }

  function loadInitialState() {
    const res = safeGetItem(STATE_KEY);
    if (!res.ok) {
      isStorageBlocked = true;
      appState = createEmptyState();
      return;
    }

    if (res.value === null) {
      if (typeof window.CALORIE_SEED_DATA === 'object' && window.CALORIE_SEED_DATA !== null) {
        const norm = normalizeStateData(window.CALORIE_SEED_DATA, createEmptyState(), false);
        if (norm.ok) {
          appState = norm.state;
          persistState();
          return;
        }
      }
      appState = createEmptyState();
      showToast('歷史資料載入失敗，可至設定匯入 JSON', 'error');
      return;
    }

    try {
      const parsed = JSON.parse(res.value);
      const norm = normalizeStateData(parsed, createEmptyState(), false);
      if (!norm.ok) throw new Error('Invalid state structure');
      appState = norm.state;
    } catch {
      corruptRawString = res.value;
      safeSetItem(CORRUPT_BACKUP_KEY, res.value);
      isReadOnlyMode = true;
      appState = createEmptyState();
    }
  }

  function persistState() {
    if (isReadOnlyMode) return false;
    if (isStorageBlocked) {
      showToast('目前無法儲存資料', 'error');
      return false;
    }
    appState.updatedAt = Date.now();
    const ok = safeSetItem(STATE_KEY, JSON.stringify(appState));
    if (!ok) {
      showToast('儲存失敗：本機儲存空間不足或受限', 'error');
      return false;
    }
    return true;
  }

  function ensureWritable() {
    if (isReadOnlyMode) {
      showToast('目前為唯讀保護模式，請先匯入還原或確認重置', 'error');
      return false;
    }
    if (isStorageBlocked) {
      showToast('目前無法儲存資料（瀏覽器限制本機儲存空間）', 'error');
      return false;
    }
    return true;
  }

  // -------------------- 計算邏輯 --------------------
  function getEffectiveGoals(dateISO = selectedDate) {
    const g = appState.goals;
    if (g.useDynamicLimit) {
      const active = roundInt(appState.activeKcalByDate[dateISO] || 0);
      const rawMax = g.bmr + active - g.deficit;
      const calMax = Math.max(800, Math.round(rawMax));
      const calMin = Math.max(700, calMax - 100);
      return {
        isDynamic: true,
        active,
        rawMax,
        hitFloor: rawMax < 800,
        calMin,
        calMax,
        bmr: g.bmr,
        deficit: g.deficit,
        proMin: g.proMin,
        proMax: g.proMax,
        carbTarget: g.carbTarget,
        fatTarget: g.fatTarget
      };
    }
    return {
      isDynamic: false,
      active: roundInt(appState.activeKcalByDate[dateISO] || 0),
      rawMax: g.calMax,
      hitFloor: false,
      calMin: g.calMin,
      calMax: g.calMax,
      bmr: g.bmr,
      deficit: g.deficit,
      proMin: g.proMin,
      proMax: g.proMax,
      carbTarget: g.carbTarget,
      fatTarget: g.fatTarget
    };
  }

  function calcDayTotals(dateISO) {
    const list = appState.recordsByDate[dateISO] || [];
    let kcal = 0;
    let pro = 0;
    let carb = 0;
    let fat = 0;
    for (const r of list) {
      kcal += Number(r.kcal) || 0;
      pro += Number(r.pro) || 0;
      carb += Number(r.carb) || 0;
      fat += Number(r.fat) || 0;
    }
    return {
      count: list.length,
      kcal: roundInt(kcal),
      pro: round1(pro),
      carb: round1(carb),
      fat: round1(fat)
    };
  }

  // -------------------- 唯讀與橫幅渲染 --------------------
  function renderTopBanners() {
    document.getElementById('banner-readonly').classList.toggle('hidden', !isReadOnlyMode);
    document.getElementById('banner-storage-blocked').classList.toggle('hidden', !isStorageBlocked);
    const btnExport = document.getElementById('btn-export-file');
    const btnCopy = document.getElementById('btn-copy-json');
    if (btnExport) btnExport.disabled = isReadOnlyMode;
    if (btnCopy) btnCopy.disabled = isReadOnlyMode;
  }

  // -------------------- 頁面渲染：共用頂部列 --------------------
  function renderHeaderDate() {
    const picker = document.getElementById('date-picker');
    if (picker.value !== selectedDate) picker.value = selectedDate;
    const today = getTodayISO();
    document.getElementById('today-tag').classList.toggle('hidden', selectedDate !== today);
  }

  // -------------------- 頁面渲染：分頁一 今日結算 --------------------
  function renderTodayTab() {
    const totals = calcDayTotals(selectedDate);
    const eff = getEffectiveGoals(selectedDate);
    const g = appState.goals;

    // 總覽卡
    const diff = eff.calMax - totals.kcal;
    const remLabel = document.getElementById('rem-label');
    const remVal = document.getElementById('rem-kcal-val');
    const calBar = document.getElementById('cal-progress-fill');
    const kpiCalBar = document.getElementById('kpi-cal-bar');
    const kpiCalStatus = document.getElementById('kpi-cal-status');

    if (diff >= 0) {
      remLabel.textContent = '今日剩餘可用熱量';
      remVal.textContent = formatInt(diff);
      remVal.classList.remove('is-over');
      calBar.classList.remove('is-over');
      kpiCalBar.classList.remove('is-over');
      kpiCalStatus.textContent = '達標中';
      kpiCalStatus.classList.remove('is-over');
    } else {
      remLabel.textContent = '今日超出紅線熱量';
      remVal.textContent = `超出 ${formatInt(Math.abs(diff))}`;
      remVal.classList.add('is-over');
      calBar.classList.add('is-over');
      kpiCalBar.classList.add('is-over');
      kpiCalStatus.textContent = '已超標';
      kpiCalStatus.classList.add('is-over');
    }

    document.getElementById('consumed-limit-val').textContent = `${formatInt(totals.kcal)} / ${formatInt(eff.calMax)}`;
    document.getElementById('goal-range-val').textContent = `目標區間 ${formatInt(eff.calMin)}–${formatInt(eff.calMax)}`;

    const calPct = Math.min(100, eff.calMax > 0 ? Math.round((totals.kcal / eff.calMax) * 100) : 0);
    calBar.style.width = `${calPct}%`;
    kpiCalBar.style.width = `${calPct}%`;

    // 四大營養素
    document.getElementById('kpi-cal-val').textContent = formatInt(totals.kcal);

    document.getElementById('kpi-pro-val').textContent = format1(totals.pro);
    document.getElementById('kpi-pro-target').textContent = `/ ${g.proMin}–${g.proMax}g`;
    const proPct = Math.min(100, g.proMax > 0 ? Math.round((totals.pro / g.proMax) * 100) : 0);
    document.getElementById('kpi-pro-bar').style.width = `${proPct}%`;
    document.getElementById('kpi-pro-status').classList.toggle('hidden', totals.pro < g.proMin);

    document.getElementById('kpi-carb-val').textContent = format1(totals.carb);
    document.getElementById('kpi-carb-target').textContent = `/ ${g.carbTarget}g`;
    const carbOver = totals.carb > g.carbTarget;
    const carbPct = Math.min(100, g.carbTarget > 0 ? Math.round((totals.carb / g.carbTarget) * 100) : 0);
    const carbBar = document.getElementById('kpi-carb-bar');
    carbBar.style.width = `${carbPct}%`;
    carbBar.classList.toggle('is-over', carbOver);
    const carbStatus = document.getElementById('kpi-carb-status');
    carbStatus.classList.toggle('hidden', !carbOver);
    carbStatus.classList.toggle('is-over', carbOver);

    document.getElementById('kpi-fat-val').textContent = format1(totals.fat);
    document.getElementById('kpi-fat-target').textContent = `/ ${g.fatTarget}g`;
    const fatOver = totals.fat > g.fatTarget;
    const fatPct = Math.min(100, g.fatTarget > 0 ? Math.round((totals.fat / g.fatTarget) * 100) : 0);
    const fatBar = document.getElementById('kpi-fat-bar');
    fatBar.style.width = `${fatPct}%`;
    fatBar.classList.toggle('is-over', fatOver);
    const fatStatus = document.getElementById('kpi-fat-status');
    fatStatus.classList.toggle('hidden', !fatOver);
    fatStatus.classList.toggle('is-over', fatOver);

    // 動態紅線 TDEE
    const toggleDyn = document.getElementById('toggle-dynamic');
    toggleDyn.checked = eff.isDynamic;
    document.getElementById('tdee-body').classList.toggle('hidden', !eff.isDynamic);
    document.getElementById('tdee-subtitle').textContent = eff.isDynamic
      ? 'BMR + 今日運動大卡 - 赤字 = 今日紅線'
      : `目前採固定熱量上限 ${formatInt(g.calMax)} kcal`;
    document.getElementById('tdee-bmr').textContent = formatInt(eff.bmr);
    document.getElementById('tdee-active').textContent = formatInt(eff.active);
    document.getElementById('tdee-deficit').textContent = formatInt(eff.deficit);
    document.getElementById('tdee-result').textContent = `${formatInt(eff.calMax)} kcal`;
    document.getElementById('tdee-floor-note').classList.toggle('hidden', !eff.hitFloor);

    // AI 預覽日期標籤
    document.getElementById('ai-preview-date-label').textContent = `寫入日期：${selectedDate}`;

    // 今日餐點明細與進食總結摘要
    renderMealList();
    renderNoteRuleSummary();
  }

  function syncActiveInputFromState() {
    const saved = roundInt(appState.activeKcalByDate[selectedDate] || 0);
    document.getElementById('input-active-kcal').value = String(saved);
    document.getElementById('active-draft-hint').classList.add('hidden');
  }

  function updateActiveDraftHint() {
    const saved = roundInt(appState.activeKcalByDate[selectedDate] || 0);
    const raw = document.getElementById('input-active-kcal').value.trim();
    const parsed = parseUserNumericInput(raw, false);
    const isDirty = !parsed.ok || parsed.value !== saved;
    document.getElementById('active-draft-hint').classList.toggle('hidden', !isDirty);
  }

  function revokeMealThumbUrls(urls = mealThumbUrls) {
    for (const u of urls) {
      try { URL.revokeObjectURL(u); } catch {}
    }
    if (urls === mealThumbUrls) mealThumbUrls = [];
  }

  function buildMealGroupsFragment(records, rowDate, photoUrlMap) {
    const frag = document.createDocumentFragment();
    for (const cat of CATEGORIES) {
      const items = records.filter((r) => r.category === cat);
      if (items.length === 0) continue;

      const group = document.createElement('div');
      group.className = 'meal-group';

      const head = document.createElement('div');
      head.className = 'meal-group-head';
      const titleSpan = document.createElement('span');
      titleSpan.textContent = cat;
      const sumKcal = items.reduce((acc, it) => acc + (Number(it.kcal) || 0), 0);
      const sumSpan = document.createElement('span');
      sumSpan.className = 'tabular-nums';
      sumSpan.textContent = `${formatInt(sumKcal)} kcal`;
      head.append(titleSpan, sumSpan);

      const listEl = document.createElement('div');
      listEl.className = 'meal-group-list';

      for (const item of items) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'meal-row';
        btn.addEventListener('click', () => openMealModal(rowDate, item));

        const thumbUrl = photoUrlMap ? photoUrlMap.get(item.id) : '';
        if (thumbUrl) {
          const img = document.createElement('img');
          img.src = thumbUrl;
          img.alt = item.name;
          img.className = 'meal-row-thumb';
          btn.appendChild(img);
        }

        const main = document.createElement('div');
        main.className = 'meal-row-main';

        const nameEl = document.createElement('div');
        nameEl.className = 'meal-row-name';
        nameEl.textContent = item.name;

        const macrosEl = document.createElement('div');
        macrosEl.className = 'meal-row-macros tabular-nums';
        macrosEl.textContent = `蛋白 ${format1(item.pro)}g・碳水 ${format1(item.carb)}g・脂肪 ${format1(item.fat)}g`;

        main.append(nameEl, macrosEl);

        const kcalEl = document.createElement('div');
        kcalEl.className = 'meal-row-kcal tabular-nums';
        kcalEl.textContent = `${formatInt(item.kcal)} kcal`;

        btn.append(main, kcalEl);
        listEl.appendChild(btn);
      }

      group.append(head, listEl);
      frag.appendChild(group);
    }
    return frag;
  }

  function renderMealList() {
    const token = ++mealRenderToken;
    const container = document.getElementById('meal-list-container');
    const rowDate = selectedDate;
    const records = (appState.recordsByDate[rowDate] || []).map((r) => ({ ...r }));

    if (records.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = '本日尚無飲食紀錄，可點擊上方日期切換查看過往紀錄，或由記帳入口新增第一餐。';
      container.replaceChildren(empty);
      revokeMealThumbUrls();
      return;
    }

    const photoIds = records.filter((r) => r.hasPhoto === true).map((r) => r.id);
    if (photoIds.length === 0) {
      const frag = buildMealGroupsFragment(records, rowDate, null);
      container.replaceChildren(frag);
      revokeMealThumbUrls();
      return;
    }

    idbGetManyPhotos(photoIds).then((blobMap) => {
      const newUrls = [];
      const urlMap = new Map();
      for (const [id, blob] of blobMap.entries()) {
        const url = URL.createObjectURL(blob);
        newUrls.push(url);
        urlMap.set(id, url);
      }
      if (token !== mealRenderToken) {
        revokeMealThumbUrls(newUrls);
        return;
      }
      const frag = buildMealGroupsFragment(records, rowDate, urlMap);
      container.replaceChildren(frag);
      revokeMealThumbUrls();
      mealThumbUrls = newUrls;
    }).catch(() => {
      if (token !== mealRenderToken) return;
      const frag = buildMealGroupsFragment(records, rowDate, null);
      container.replaceChildren(frag);
      revokeMealThumbUrls();
    });
  }

  // -------------------- 頁面渲染：分頁二 常用食物庫 --------------------
  function buildFavoritesCatalog() {
    const hiddenSet = new Set(appState.hiddenFavorites);
    const customMap = new Map();
    for (const f of appState.favorites) {
      customMap.set(f.name, { ...f, source: 'custom' });
    }

    // 兩階段掃描 recordsByDate（日期降序，同日由尾端最新往前）
    const unscaledMap = new Map();
    const scaledMap = new Map();
    const sortedDates = Object.keys(appState.recordsByDate).sort((a, b) => b.localeCompare(a));

    for (const dateKey of sortedDates) {
      const list = appState.recordsByDate[dateKey] || [];
      for (let i = list.length - 1; i >= 0; i--) {
        const r = list[i];
        const rawName = String(r.name || '').trim();
        const multMatch = rawName.match(MULT_SUFFIX_RE);
        const baseName = stripMultSuffix(rawName);
        if (!baseName || PLACEHOLDER_NAMES.has(baseName)) continue;

        if (!multMatch) {
          if (!unscaledMap.has(baseName)) {
            unscaledMap.set(baseName, {
              name: baseName,
              category: r.category,
              kcal: roundInt(r.kcal),
              pro: round1(r.pro),
              carb: round1(r.carb),
              fat: round1(r.fat),
              source: 'history'
            });
          }
        } else if (!scaledMap.has(baseName)) {
          const factor = Number(multMatch[1]);
          if (factor > 0) {
            scaledMap.set(baseName, {
              name: baseName,
              category: r.category,
              kcal: roundInt(r.kcal / factor),
              pro: round1(r.pro / factor),
              carb: round1(r.carb / factor),
              fat: round1(r.fat / factor),
              source: 'history'
            });
          }
        }
      }
    }

    const historyNamesSet = new Set([...unscaledMap.keys(), ...scaledMap.keys()]);
    const mergedMap = new Map();

    for (const name of historyNamesSet) {
      if (hiddenSet.has(name)) continue;
      mergedMap.set(name, unscaledMap.get(name) || scaledMap.get(name));
    }

    for (const [name, item] of customMap.entries()) {
      mergedMap.set(name, item);
    }

    return {
      items: Array.from(mergedMap.values()),
      historyNamesSet
    };
  }

  function renderFavoritesTab() {
    const { items, historyNamesSet } = buildFavoritesCatalog();
    const query = favSearchQuery.trim().toLowerCase();
    const filtered = query
      ? items.filter((it) => it.name.toLowerCase().includes(query))
      : items;

    const container = document.getElementById('fav-list-container');
    container.textContent = '';

    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = query ? '找不到符合關鍵字的常用食物。' : '尚無常用食物，可先新增餐點或點擊右上方「+ 新增自訂」。';
      container.appendChild(empty);
    } else {
      for (const item of filtered) {
        const row = document.createElement('div');
        row.className = 'fav-item';

        const main = document.createElement('div');
        main.className = 'fav-item-main';

        const titleRow = document.createElement('div');
        titleRow.className = 'fav-item-title-row';

        const nameEl = document.createElement('span');
        nameEl.className = 'fav-item-name';
        nameEl.textContent = item.name;

        const catTag = document.createElement('span');
        catTag.className = 'badge-tag';
        catTag.textContent = item.category;

        titleRow.append(nameEl, catTag);

        const scaledKcal = roundInt(item.kcal * favMultiplier);
        const scaledPro = round1(item.pro * favMultiplier);
        const scaledCarb = round1(item.carb * favMultiplier);
        const scaledFat = round1(item.fat * favMultiplier);

        const macroEl = document.createElement('div');
        macroEl.className = 'meal-row-macros tabular-nums';
        const multText = favMultiplier !== 1 ? ` (×${favMultiplier})` : '';
        macroEl.textContent = `${formatInt(scaledKcal)} kcal${multText}・P ${format1(scaledPro)}g・C ${format1(scaledCarb)}g・F ${format1(scaledFat)}g`;

        main.append(titleRow, macroEl);

        const actions = document.createElement('div');
        actions.className = 'fav-item-actions';

        if (item.source === 'custom') {
          const btnEdit = document.createElement('button');
          btnEdit.type = 'button';
          btnEdit.className = 'btn btn-outline btn-sm';
          btnEdit.textContent = '編輯';
          btnEdit.addEventListener('click', () => openFavModal(item));
          actions.appendChild(btnEdit);
        }

        const btnDel = document.createElement('button');
        btnDel.type = 'button';
        btnDel.className = 'btn btn-outline btn-sm';
        btnDel.textContent = '移除';
        btnDel.addEventListener('click', () => removeFavoriteItem(item, historyNamesSet));

        const btnAdd = document.createElement('button');
        btnAdd.type = 'button';
        btnAdd.className = 'btn btn-primary btn-sm';
        btnAdd.textContent = '加入';
        btnAdd.addEventListener('click', () => addFavoriteToSelectedDate(item));

        actions.append(btnDel, btnAdd);
        row.append(main, actions);
        container.appendChild(row);
      }
    }

    const hiddenCount = appState.hiddenFavorites.length;
    const footer = document.getElementById('fav-hidden-footer');
    footer.classList.toggle('hidden', hiddenCount === 0);
    if (hiddenCount > 0) {
      document.getElementById('fav-hidden-count').textContent = `已隱藏 ${hiddenCount} 筆歷史彙整項目`;
    }
  }

  function addFavoriteToSelectedDate(item) {
    if (!ensureWritable()) return;
    const targetCat = favTargetCategory === '__auto__' ? item.category : favTargetCategory;
    const finalName = favMultiplier !== 1 ? `${item.name} (×${favMultiplier})` : item.name;
    const entry = {
      id: generateUUID(),
      name: finalName,
      category: CATEGORIES.includes(targetCat) ? targetCat : '點心',
      kcal: roundInt(item.kcal * favMultiplier),
      pro: round1(item.pro * favMultiplier),
      carb: round1(item.carb * favMultiplier),
      fat: round1(item.fat * favMultiplier),
      hasPhoto: false,
      updatedAt: Date.now()
    };
    if (!appState.recordsByDate[selectedDate]) appState.recordsByDate[selectedDate] = [];
    appState.recordsByDate[selectedDate].push(entry);
    if (persistState()) {
      showToast(`已加入 ${selectedDate}（${entry.category}）`);
      renderAll();
    }
  }

  function removeFavoriteItem(item, historyNamesSet) {
    if (!ensureWritable()) return;
    if (item.source === 'custom') {
      appState.favorites = appState.favorites.filter((f) => f.name !== item.name);
    }
    if (historyNamesSet.has(item.name) && !appState.hiddenFavorites.includes(item.name)) {
      appState.hiddenFavorites.push(item.name);
    }
    if (persistState()) {
      showToast('已從常用食物庫移除');
      renderFavoritesTab();
    }
  }

  // -------------------- 頁面渲染：分頁三 三日趨勢藍圖 --------------------
  function renderTrendTab() {
    const dates = [
      shiftDateISO(selectedDate, -2),
      shiftDateISO(selectedDate, -1),
      selectedDate
    ];
    document.getElementById('trend-range-label').textContent = `區間：${dates[0]} ～ ${dates[2]}`;

    let activeDays = 0;
    let sumKcal = 0;
    let sumPro = 0;
    let sumCarb = 0;
    let sumFat = 0;
    let sumRealDeficit = 0;
    let sumLimitDiff = 0;

    const barData = [];
    const barColors = [];
    const proLineData = [];
    const limitLineData = [];

    for (const d of dates) {
      const totals = calcDayTotals(d);
      const eff = getEffectiveGoals(d);
      limitLineData.push(eff.calMax);

      if (totals.count > 0) {
        activeDays++;
        sumKcal += totals.kcal;
        sumPro += totals.pro;
        sumCarb += totals.carb;
        sumFat += totals.fat;
        sumRealDeficit += (eff.bmr + eff.active - totals.kcal);
        sumLimitDiff += (eff.calMax - totals.kcal);

        barData.push(totals.kcal);
        barColors.push(totals.kcal > eff.calMax ? '#DC2626' : '#2563EB');
        proLineData.push(totals.pro);
      } else {
        barData.push(0);
        barColors.push('#E5E7EB');
        proLineData.push(null);
      }
    }

    document.getElementById('trend-active-days-badge').textContent = `有效 ${activeDays} 天`;
    document.getElementById('trend-avg-kcal').textContent = activeDays > 0 ? formatInt(sumKcal / activeDays) : '0';
    document.getElementById('trend-avg-pro').textContent = activeDays > 0 ? format1(sumPro / activeDays) : '0.0';
    document.getElementById('trend-avg-carb').textContent = activeDays > 0 ? format1(sumCarb / activeDays) : '0.0';
    document.getElementById('trend-avg-fat').textContent = activeDays > 0 ? format1(sumFat / activeDays) : '0.0';

    const isDyn = appState.goals.useDynamicLimit;
    const realBox = document.getElementById('trend-real-deficit-box');
    realBox.classList.toggle('hidden', !isDyn);
    if (isDyn) {
      const realValEl = document.getElementById('trend-real-deficit-val');
      const rInt = Math.round(sumRealDeficit);
      realValEl.textContent = rInt >= 0 ? `${formatInt(rInt)} kcal` : `盈餘 ${formatInt(Math.abs(rInt))} kcal`;
      realValEl.classList.toggle('is-over', rInt < 0);
    }

    const diffLabel = document.getElementById('trend-limit-diff-label');
    diffLabel.textContent = isDyn ? '距離三日紅線差額' : '距離三日目標差額';
    const diffValEl = document.getElementById('trend-limit-diff-val');
    const dInt = Math.round(sumLimitDiff);
    diffValEl.textContent = dInt >= 0 ? `剩餘 ${formatInt(dInt)} kcal` : `超出 ${formatInt(Math.abs(dInt))} kcal`;
    diffValEl.classList.toggle('is-over', dInt < 0);

    // 僅在分頁三處於顯示狀態時初始化或更新 Chart.js 與趨勢診斷卡
    if (activeTab !== 'tab-trend') return;
    renderTrendNoteCard();
    updateTrendAiAvailabilityUI();
    if (activeTab !== 'tab-trend') return;

    const wrap = document.getElementById('trend-chart-wrap');
    const fallback = document.getElementById('trend-chart-fallback');
    if (typeof Chart === 'undefined') {
      wrap.classList.add('hidden');
      fallback.classList.remove('hidden');
      return;
    }
    wrap.classList.remove('hidden');
    fallback.classList.add('hidden');

    const labels = dates.map(formatShortMD);
    const canvas = document.getElementById('trendChart');
    if (trendChartInstance) {
      trendChartInstance.data.labels = labels;
      trendChartInstance.data.datasets[0].data = limitLineData;
      trendChartInstance.data.datasets[1].data = proLineData;
      trendChartInstance.data.datasets[2].data = barData;
      trendChartInstance.data.datasets[2].backgroundColor = barColors;
      trendChartInstance.update();
      trendChartInstance.resize();
    } else {
      trendChartInstance = new Chart(canvas.getContext('2d'), {
        data: {
          labels,
          datasets: [
            {
              type: 'line',
              label: '當日紅線上限 (kcal)',
              data: limitLineData,
              yAxisID: 'y',
              order: 0,
              borderColor: '#6B7280',
              borderWidth: 1.5,
              borderDash: [4, 4],
              pointRadius: 3,
              pointBackgroundColor: '#6B7280',
              fill: false,
              tension: 0
            },
            {
              type: 'line',
              label: '蛋白質 (g)',
              data: proLineData,
              yAxisID: 'y1',
              order: 1,
              borderColor: '#1A1A1A',
              backgroundColor: '#1A1A1A',
              borderWidth: 2,
              pointRadius: 4,
              spanGaps: false,
              fill: false,
              tension: 0.2
            },
            {
              type: 'bar',
              label: '已攝取熱量 (kcal)',
              data: barData,
              yAxisID: 'y',
              order: 2,
              backgroundColor: barColors,
              borderRadius: 6,
              maxBarThickness: 44
            }
          ]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          interaction: { mode: 'index', intersect: false },
          plugins: {
            legend: {
              position: 'bottom',
              labels: { boxWidth: 12, color: '#6B7280', font: { size: 12 } }
            }
          },
          scales: {
            y: {
              type: 'linear',
              position: 'left',
              beginAtZero: true,
              grid: { color: '#E5E7EB' },
              ticks: { color: '#6B7280', font: { size: 11 } }
            },
            y1: {
              type: 'linear',
              position: 'right',
              beginAtZero: true,
              grid: { drawOnChartArea: false },
              ticks: { color: '#1A1A1A', font: { size: 11 } }
            },
            x: {
              grid: { display: false },
              ticks: { color: '#1A1A1A', font: { size: 12 } }
            }
          }
        }
      });
    }
  }

  function renderAll() {
    renderTopBanners();
    renderHeaderDate();
    renderTodayTab();
    if (activeTab === 'tab-favorites') renderFavoritesTab();
    if (activeTab === 'tab-trend') renderTrendTab();
    updateAiAvailabilityUI();
    updateNoteAiAvailabilityUI();
  }

  // -------------------- 彈窗控制與雙層確認 --------------------
  function openModal(id) {
    document.getElementById(id).classList.remove('hidden');
  }

  function closeModal(id) {
    document.getElementById(id).classList.add('hidden');
    if (id === 'modal-card-preview' && currentCardBlobUrl) {
      URL.revokeObjectURL(currentCardBlobUrl);
      currentCardBlobUrl = '';
      currentCardFile = null;
      document.getElementById('card-preview-img').src = '';
    }
    if (id === 'modal-meal') {
      modalPhotoToken++;
      clearModalPhotoPreview();
      pendingModalBlob = null;
      photoAction = 'keep';
    }
  }

  function askConfirm(message, title = '確認操作') {
    return new Promise((resolve) => {
      confirmResolver = resolve;
      document.getElementById('modal-confirm-title').textContent = title;
      document.getElementById('modal-confirm-msg').textContent = message;
      openModal('modal-confirm');
    });
  }

  // -------------------- 餐點新增／編輯彈窗 --------------------
  function clearModalPhotoPreview() {
    if (modalPreviewUrl) {
      try { URL.revokeObjectURL(modalPreviewUrl); } catch {}
      modalPreviewUrl = '';
    }
    document.getElementById('meal-photo-preview-img').src = '';
    document.getElementById('meal-photo-preview-wrap').classList.add('hidden');
    document.getElementById('meal-photo-remote-hint').classList.add('hidden');
    document.getElementById('btn-meal-remove-photo').classList.add('hidden');
  }

  function setMealModalBusy(busy) {
    isMealSaving = busy;
    document.getElementById('btn-save-meal').disabled = busy;
    document.getElementById('btn-save-meal').textContent = busy ? '儲存中...' : '儲存';
    document.getElementById('btn-cancel-meal').disabled = busy;
    document.getElementById('btn-close-meal-modal').disabled = busy;
    document.getElementById('btn-delete-meal').disabled = busy;
    document.getElementById('btn-meal-remove-photo').disabled = busy;
    document.getElementById('meal-photo-input').disabled = busy;
    document.getElementById('lbl-meal-photo').classList.toggle('is-disabled', busy);
  }

  function openMealModal(dateISO, item = null) {
    const token = ++modalPhotoToken;
    clearModalPhotoPreview();
    pendingModalBlob = null;
    photoAction = 'keep';
    setMealModalBusy(false);

    editingMealCtx = item ? { dateISO, id: item.id, hasPhoto: item.hasPhoto === true } : null;
    document.getElementById('modal-meal-title').textContent = item ? '編輯餐點紀錄' : '手動輸入餐點';
    document.getElementById('meal-form-category').value = item ? item.category : document.getElementById('ai-meal-category').value;
    document.getElementById('meal-form-name').value = item ? item.name : '';
    document.getElementById('meal-form-kcal').value = item ? String(item.kcal) : '';
    document.getElementById('meal-form-pro').value = item ? String(item.pro) : '';
    document.getElementById('meal-form-carb').value = item ? String(item.carb) : '';
    document.getElementById('meal-form-fat').value = item ? String(item.fat) : '';
    document.getElementById('btn-delete-meal').classList.toggle('hidden', !item);
    openModal('modal-meal');

    if (item && item.hasPhoto === true) {
      idbGetPhoto(item.id).then((blob) => {
        if (token !== modalPhotoToken) return;
        if (blob) {
          modalPreviewUrl = URL.createObjectURL(blob);
          document.getElementById('meal-photo-preview-img').src = modalPreviewUrl;
          document.getElementById('meal-photo-preview-wrap').classList.remove('hidden');
          document.getElementById('btn-meal-remove-photo').classList.remove('hidden');
        } else {
          document.getElementById('meal-photo-remote-hint').classList.remove('hidden');
          document.getElementById('btn-meal-remove-photo').classList.remove('hidden');
        }
      });
    }
  }

  async function saveMealModal() {
    if (isMealSaving || !ensureWritable()) return;
    const name = document.getElementById('meal-form-name').value.trim();
    if (!name) {
      showToast('請輸入餐點名稱', 'error');
      return;
    }
    const cat = normalizeCategory(document.getElementById('meal-form-category').value);
    const kcalP = parseUserNumericInput(document.getElementById('meal-form-kcal').value, false);
    const proP = parseUserNumericInput(document.getElementById('meal-form-pro').value, true);
    const carbP = parseUserNumericInput(document.getElementById('meal-form-carb').value, true);
    const fatP = parseUserNumericInput(document.getElementById('meal-form-fat').value, true);
    if (!kcalP.ok || !proP.ok || !carbP.ok || !fatP.ok) {
      showToast('營養素或熱量格式錯誤（不可為負數）', 'error');
      return;
    }

    const origHasPhoto = editingMealCtx ? editingMealCtx.hasPhoto : false;
    let nextHasPhoto = origHasPhoto;
    if (photoAction === 'replace' && pendingModalBlob) nextHasPhoto = true;
    else if (photoAction === 'remove') nextHasPhoto = false;

    const mealId = editingMealCtx ? editingMealCtx.id : generateUUID();
    const targetDate = editingMealCtx ? editingMealCtx.dateISO : selectedDate;
    const entry = {
      id: mealId,
      name,
      category: cat === '__cardio__' ? '點心' : cat,
      kcal: kcalP.value,
      pro: proP.value,
      carb: carbP.value,
      fat: fatP.value,
      hasPhoto: nextHasPhoto,
      updatedAt: Date.now()
    };

    const prevListSnapshot = appState.recordsByDate[targetDate]
      ? appState.recordsByDate[targetDate].map((r) => ({ ...r }))
      : null;

    setMealModalBusy(true);
    try {
      if (!appState.recordsByDate[targetDate]) appState.recordsByDate[targetDate] = [];
      if (editingMealCtx) {
        const idx = appState.recordsByDate[targetDate].findIndex((r) => r.id === mealId);
        if (idx >= 0) appState.recordsByDate[targetDate][idx] = entry;
        else appState.recordsByDate[targetDate].push(entry);
      } else {
        appState.recordsByDate[targetDate].push(entry);
      }

      if (!persistState()) {
        if (prevListSnapshot) appState.recordsByDate[targetDate] = prevListSnapshot;
        else delete appState.recordsByDate[targetDate];
        return;
      }

      let photoWriteFailed = false;
      if (photoAction === 'replace' && pendingModalBlob) {
        const putRes = await idbPutPhoto(mealId, pendingModalBlob);
        if (!putRes.ok) {
          photoWriteFailed = true;
          entry.hasPhoto = origHasPhoto;
          persistState();
        }
      } else if (photoAction === 'remove') {
        await idbDeletePhoto(mealId);
      }

      const wasEdit = Boolean(editingMealCtx);
      closeModal('modal-meal');
      if (photoWriteFailed) {
        showToast('已儲存餐點文字，但無法儲存照片至本機資料庫', 'error');
      } else {
        showToast(wasEdit ? '已更新餐點紀錄' : '已新增餐點紀錄');
      }
      renderAll();
    } finally {
      setMealModalBusy(false);
    }
  }

  async function deleteMealFromModal() {
    if (isMealSaving || !ensureWritable() || !editingMealCtx) return;
    const yes = await askConfirm('確定要刪除這筆餐點紀錄嗎？', '刪除餐點');
    if (!yes) return;
    const { dateISO, id } = editingMealCtx;
    const prevListSnapshot = appState.recordsByDate[dateISO]
      ? appState.recordsByDate[dateISO].map((r) => ({ ...r }))
      : null;
    const prevDeletedTs = appState.deletedIds ? appState.deletedIds[id] : undefined;

    setMealModalBusy(true);
    try {
      const list = (appState.recordsByDate[dateISO] || []).filter((r) => r.id !== id);
      if (list.length > 0) appState.recordsByDate[dateISO] = list;
      else delete appState.recordsByDate[dateISO];
      if (!appState.deletedIds) appState.deletedIds = {};
      appState.deletedIds[id] = Date.now();

      if (!persistState()) {
        if (prevListSnapshot) appState.recordsByDate[dateISO] = prevListSnapshot;
        else delete appState.recordsByDate[dateISO];
        if (prevDeletedTs === undefined) delete appState.deletedIds[id];
        else appState.deletedIds[id] = prevDeletedTs;
        return;
      }

      await idbDeletePhoto(id);
      closeModal('modal-meal');
      showToast('已刪除餐點紀錄');
      renderAll();
    } finally {
      setMealModalBusy(false);
    }
  }

  // -------------------- 自訂常用食物彈窗 --------------------
  function openFavModal(item = null) {
    editingFavName = item ? item.name : null;
    document.getElementById('modal-fav-title').textContent = item ? '編輯自訂常用食物' : '新增自訂常用食物';
    document.getElementById('fav-form-category').value = item ? item.category : '早餐';
    document.getElementById('fav-form-name').value = item ? item.name : '';
    document.getElementById('fav-form-kcal').value = item ? String(item.kcal) : '';
    document.getElementById('fav-form-pro').value = item ? String(item.pro) : '';
    document.getElementById('fav-form-carb').value = item ? String(item.carb) : '';
    document.getElementById('fav-form-fat').value = item ? String(item.fat) : '';
    openModal('modal-fav');
  }

  function saveFavModal() {
    if (!ensureWritable()) return;
    const name = document.getElementById('fav-form-name').value.trim();
    if (!name) {
      showToast('請輸入食物名稱', 'error');
      return;
    }
    if (PLACEHOLDER_NAMES.has(name) || MULT_SUFFIX_RE.test(name)) {
      showToast('食物名稱不可為餐別佔位字或含倍率標註', 'error');
      return;
    }
    const collision = appState.favorites.some((f) => f.name === name && f.name !== editingFavName);
    if (collision) {
      showToast('已存在同名的自訂常用食物', 'error');
      return;
    }

    const cat = normalizeCategory(document.getElementById('fav-form-category').value);
    const kcalP = parseUserNumericInput(document.getElementById('fav-form-kcal').value, false);
    const proP = parseUserNumericInput(document.getElementById('fav-form-pro').value, true);
    const carbP = parseUserNumericInput(document.getElementById('fav-form-carb').value, true);
    const fatP = parseUserNumericInput(document.getElementById('fav-form-fat').value, true);
    if (!kcalP.ok || !proP.ok || !carbP.ok || !fatP.ok) {
      showToast('營養素或熱量格式錯誤（不可為負數）', 'error');
      return;
    }

    const { historyNamesSet } = buildFavoritesCatalog();
    const overwroteHistory = historyNamesSet.has(name);

    const newItem = {
      id: generateUUID(),
      name,
      category: cat === '__cardio__' ? '點心' : cat,
      kcal: kcalP.value,
      pro: proP.value,
      carb: carbP.value,
      fat: fatP.value
    };

    if (editingFavName) {
      const idx = appState.favorites.findIndex((f) => f.name === editingFavName);
      if (idx >= 0) {
        newItem.id = appState.favorites[idx].id;
        appState.favorites[idx] = newItem;
      } else {
        appState.favorites.push(newItem);
      }
      if (editingFavName !== name && historyNamesSet.has(editingFavName)) {
        if (!appState.hiddenFavorites.includes(editingFavName)) {
          appState.hiddenFavorites.push(editingFavName);
        }
      }
    } else {
      appState.favorites.push(newItem);
    }

    appState.hiddenFavorites = appState.hiddenFavorites.filter((h) => h !== name);

    if (persistState()) {
      closeModal('modal-fav');
      showToast(overwroteHistory ? '已儲存並覆蓋歷史數值' : '已儲存常用食物');
      renderFavoritesTab();
    }
  }

  // -------------------- AI 拍照／文字算熱量 --------------------
  function updateAiAvailabilityUI() {
    const key = getApiKey();
    const online = navigator.onLine !== false;
    const hint = document.getElementById('ai-availability-hint');
    const btnAnalyze = document.getElementById('btn-ai-analyze');
    const btnRecalc = document.getElementById('btn-ai-recalc');

    if (!online) {
      hint.textContent = '目前為離線狀態，請使用「手動輸入」或「常用食物庫」。';
      hint.classList.remove('hidden');
      btnAnalyze.disabled = true;
      btnRecalc.disabled = true;
      return;
    }
    if (!key) {
      hint.textContent = '尚未設定 Gemini API Key，請至右上角「設定」填入，或先使用手動輸入。';
      hint.classList.remove('hidden');
      btnAnalyze.disabled = true;
      btnRecalc.disabled = true;
      return;
    }
    hint.classList.add('hidden');
    btnAnalyze.disabled = isAiBusy;
    btnRecalc.disabled = isAiBusy;
  }

  function setAiBusy(busy) {
    isAiBusy = busy;
    document.getElementById('btn-ai-analyze').disabled = busy;
    document.getElementById('btn-ai-analyze').textContent = busy ? '分析中...' : 'AI 分析';
    document.getElementById('btn-ai-recalc').disabled = busy;
    document.getElementById('btn-ai-recalc').textContent = busy ? '計算中...' : '重新計算';
    document.getElementById('btn-confirm-preview').disabled = busy;
    document.getElementById('btn-remove-photo').disabled = busy;
    document.getElementById('ai-photo-input').disabled = busy;
    document.getElementById('ai-text-input').disabled = busy;
    document.getElementById('preview-title').disabled = busy;
    document.getElementById('preview-category').disabled = busy;
    document.getElementById('preview-kcal').disabled = busy;
    document.getElementById('preview-pro').disabled = busy;
    document.getElementById('preview-carb').disabled = busy;
    document.getElementById('preview-fat').disabled = busy;
    document.getElementById('ai-recalc-input').disabled = busy;
    if (!busy) updateAiAvailabilityUI();
  }

  function compressImageToDataUrl(file) {
    return new Promise((resolve, reject) => {
      const objUrl = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(objUrl);
        try {
          const maxSide = 1024;
          let w = img.naturalWidth || img.width;
          let h = img.naturalHeight || img.height;
          if (w > maxSide || h > maxSide) {
            if (w >= h) {
              h = Math.round((h * maxSide) / w);
              w = maxSide;
            } else {
              w = Math.round((w * maxSide) / h);
              h = maxSide;
            }
          }
          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, w);
          canvas.height = Math.max(1, h);
          const ctx = canvas.getContext('2d');
          if (!ctx) throw new Error('Canvas 2D unavailable');
          ctx.fillStyle = '#FFFFFF';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          const dataUrl = canvas.toDataURL('image/jpeg', 0.8);
          canvas.width = 0;
          canvas.height = 0;
          resolve(dataUrl);
        } catch (err) {
          reject(err);
        }
      };
      img.onerror = () => {
        URL.revokeObjectURL(objUrl);
        reject(new Error('Image decode failed'));
      };
      img.src = objUrl;
    });
  }

  function compressImageToPhotoBlob(input) {
    return new Promise((resolve, reject) => {
      const isString = typeof input === 'string';
      const objUrl = isString ? '' : URL.createObjectURL(input);
      const img = new Image();
      img.onload = () => {
        if (objUrl) URL.revokeObjectURL(objUrl);
        try {
          const maxSide = 640;
          let w = img.naturalWidth || img.width;
          let h = img.naturalHeight || img.height;
          if (!w || !h) {
            reject(new Error('Invalid image dimensions'));
            return;
          }
          if (w > maxSide || h > maxSide) {
            if (w >= h) {
              h = Math.round((h * maxSide) / w);
              w = maxSide;
            } else {
              w = Math.round((w * maxSide) / h);
              h = maxSide;
            }
          }
          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, w);
          canvas.height = Math.max(1, h);
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            reject(new Error('Canvas 2D unavailable'));
            return;
          }
          ctx.fillStyle = '#FFFFFF';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          canvas.toBlob((blob) => {
            canvas.width = 0;
            canvas.height = 0;
            if (!blob) {
              reject(new Error('toBlob failed'));
              return;
            }
            resolve(blob);
          }, 'image/jpeg', 0.7);
        } catch (err) {
          reject(err);
        }
      };
      img.onerror = () => {
        if (objUrl) URL.revokeObjectURL(objUrl);
        reject(new Error('Image decode failed'));
      };
      img.src = isString ? input : objUrl;
    });
  }

  function clearSelectedPhoto() {
    pendingPhotoDataUrl = '';
    previewPhotoDataUrl = '';
    document.getElementById('ai-photo-preview-img').src = '';
    document.getElementById('ai-photo-preview-wrap').classList.add('hidden');
  }

  async function callGeminiNutrition(parts) {
    const apiKey = getApiKey();
    if (!apiKey || !isValidAsciiKey(apiKey)) {
      throw new Error('Gemini API Key 無效，請至設定檢查');
    }

    aiAbortController = new AbortController();
    aiAbortReason = '';
    const timer = setTimeout(() => {
      aiAbortReason = 'timeout';
      if (aiAbortController) aiAbortController.abort();
    }, 25000);

    const payload = {
      systemInstruction: {
        parts: [{
          text: '你是專業台灣營養師與飲食熱量估算助手。請根據提供的餐點圖片或文字描述，估算整份餐點的總熱量 (kcal，整數)、蛋白質 (pro，g，小數1位)、碳水化合物 (carb，g，小數1位)、脂肪 (fat，g，小數1位)，並以繁體中文列出餐點名稱 (title) 與細項清單 (items 純字串陣列)。'
        }]
      },
      contents: [{ role: 'user', parts }],
      generationConfig: {
        responseMimeType: 'application/json',
        thinkingConfig: { thinkingLevel: 'minimal' },
        responseSchema: {
          type: 'OBJECT',
          properties: {
            title: { type: 'STRING' },
            items: { type: 'ARRAY', items: { type: 'STRING' } },
            kcal: { type: 'NUMBER' },
            pro: { type: 'NUMBER' },
            carb: { type: 'NUMBER' },
            fat: { type: 'NUMBER' }
          },
          required: ['title', 'items', 'kcal', 'pro', 'carb', 'fat']
        }
      }
    };

    try {
      const res = await fetch(GEMINI_ENDPOINT, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey
        },
        body: JSON.stringify(payload),
        signal: aiAbortController.signal
      });

      if (!res.ok) {
        if (res.status === 401 || res.status === 403) throw new Error('API Key 無效或無權限');
        if (res.status === 429) throw new Error('API 呼叫次數過多，請稍後再試');
        if (res.status === 404) throw new Error('找不到 Gemini 模型端點');
        if (res.status === 400) throw new Error('請求格式或圖片遭拒');
        throw new Error(`AI 服務異常 (${res.status})`);
      }

      const data = await res.json();
      if (data.promptFeedback && data.promptFeedback.blockReason) {
        throw new Error(`內容遭安全政策攔截 (${data.promptFeedback.blockReason})`);
      }
      const candidate = data.candidates && data.candidates[0];
      if (!candidate) throw new Error('AI 未回傳有效結果');
      if (candidate.finishReason && candidate.finishReason !== 'STOP') {
        throw new Error(`AI 回應未正常完成 (${candidate.finishReason})`);
      }

      const resParts = (candidate.content && candidate.content.parts) || [];
      const textPart = resParts.filter((p) => p && !p.thought && typeof p.text === 'string').map((p) => p.text).join('');
      const cleanedJson = textPart.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
      let parsed = JSON.parse(cleanedJson);
      if (Array.isArray(parsed)) parsed = parsed[0];
      if (!isPlainObject(parsed)) throw new Error('AI 回傳格式非有效物件');

      const title = typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim() : 'AI 估算餐點';
      const items = Array.isArray(parsed.items)
        ? parsed.items.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim())
        : [];
      const kcal = roundInt(parseStrictNonNeg(parsed.kcal) ?? 0);
      const pro = round1(parseStrictNonNeg(parsed.pro) ?? 0);
      const carb = round1(parseStrictNonNeg(parsed.carb) ?? 0);
      const fat = round1(parseStrictNonNeg(parsed.fat) ?? 0);

      return { title, items, kcal, pro, carb, fat };
    } catch (err) {
      if (err && err.name === 'AbortError') {
        if (aiAbortReason === 'date_change') throw new Error('__ABORTED_DATE_CHANGE__');
        throw new Error('AI 分析逾時（超過 25 秒），請再試一次');
      }
      throw err;
    } finally {
      clearTimeout(timer);
      aiAbortController = null;
      aiAbortReason = '';
    }
  }

  function renderAiPreview(result, category) {
    previewItems = result.items || [];
    document.getElementById('ai-preview-date-label').textContent = `寫入日期：${selectedDate}`;
    document.getElementById('preview-category').value = category;
    document.getElementById('preview-title').value = result.title;
    document.getElementById('preview-kcal').value = String(result.kcal);
    document.getElementById('preview-pro').value = String(result.pro);
    document.getElementById('preview-carb').value = String(result.carb);
    document.getElementById('preview-fat').value = String(result.fat);

    const listEl = document.getElementById('preview-items-list');
    listEl.textContent = '';
    for (const itemText of previewItems) {
      const li = document.createElement('li');
      li.textContent = itemText;
      listEl.appendChild(li);
    }
    document.getElementById('ai-recalc-input').value = '';
    document.getElementById('ai-preview-card').classList.remove('hidden');
  }

  async function handleAiAnalyze() {
    if (isAiBusy) return;
    const text = document.getElementById('ai-text-input').value.trim();
    if (!pendingPhotoDataUrl && !text) {
      showToast('請先選擇餐點圖片或輸入文字描述', 'error');
      return;
    }

    const parts = [];
    if (pendingPhotoDataUrl) {
      const base64 = pendingPhotoDataUrl.split(',')[1];
      parts.push({ inlineData: { mimeType: 'image/jpeg', data: base64 } });
    }
    parts.push({ text: text ? `請分析這份餐點：${text}` : '請分析這張餐點照片的熱量與三大營養素。' });

    setAiBusy(true);
    try {
      const result = await callGeminiNutrition(parts);
      previewPhotoDataUrl = pendingPhotoDataUrl;
      renderAiPreview(result, document.getElementById('ai-meal-category').value);
    } catch (err) {
      if (err.message !== '__ABORTED_DATE_CHANGE__') {
        showToast(err.message || 'AI 分析失敗', 'error');
      }
    } finally {
      setAiBusy(false);
    }
  }

  async function handleAiRecalc() {
    if (isAiBusy) return;
    const correction = document.getElementById('ai-recalc-input').value.trim();
    if (!correction) {
      showToast('請輸入補充或糾正說明', 'error');
      return;
    }

    const curTitle = document.getElementById('preview-title').value.trim() || '餐點';
    const curKcal = document.getElementById('preview-kcal').value.trim() || '0';
    const curPro = document.getElementById('preview-pro').value.trim() || '0';
    const curCarb = document.getElementById('preview-carb').value.trim() || '0';
    const curFat = document.getElementById('preview-fat').value.trim() || '0';

    const parts = [];
    if (previewPhotoDataUrl) {
      const base64 = previewPhotoDataUrl.split(',')[1];
      parts.push({ inlineData: { mimeType: 'image/jpeg', data: base64 } });
    }
    parts.push({
      text: `目前餐點估算為「${curTitle}」（熱量 ${curKcal} kcal、蛋白 ${curPro}g、碳水 ${curCarb}g、脂肪 ${curFat}g）。請依據使用者的補充糾正重新計算整份餐點：${correction}`
    });

    setAiBusy(true);
    try {
      const result = await callGeminiNutrition(parts);
      renderAiPreview(result, document.getElementById('preview-category').value);
      showToast('已重新計算營養素');
    } catch (err) {
      if (err.message !== '__ABORTED_DATE_CHANGE__') {
        showToast(err.message || '重新計算失敗，已保留原預覽內容', 'error');
      }
    } finally {
      setAiBusy(false);
    }
  }

  function setAiConfirmSaving(saving) {
    isAiConfirmSaving = saving;
    document.getElementById('btn-confirm-preview').disabled = saving;
    document.getElementById('btn-confirm-preview').textContent = saving ? '儲存中...' : '確認加入';
    document.getElementById('btn-cancel-preview').disabled = saving;
    document.getElementById('btn-remove-photo').disabled = saving;
    document.getElementById('btn-ai-analyze').disabled = saving;
    document.getElementById('btn-ai-recalc').disabled = saving;
    document.getElementById('ai-photo-input').disabled = saving;
    document.getElementById('lbl-photo-input').classList.toggle('is-disabled', saving);
    document.getElementById('preview-title').disabled = saving;
    document.getElementById('preview-category').disabled = saving;
    document.getElementById('preview-kcal').disabled = saving;
    document.getElementById('preview-pro').disabled = saving;
    document.getElementById('preview-carb').disabled = saving;
    document.getElementById('preview-fat').disabled = saving;
    document.getElementById('btn-prev-day').disabled = saving;
    document.getElementById('btn-next-day').disabled = saving;
    document.getElementById('date-picker').disabled = saving;
    if (!saving) updateAiAvailabilityUI();
  }

  async function confirmAiPreview() {
    if (isAiBusy || isAiConfirmSaving || !ensureWritable()) return;
    const targetDate = selectedDate;
    const name = document.getElementById('preview-title').value.trim();
    if (!name) {
      showToast('請輸入餐點名稱', 'error');
      return;
    }
    const kcalP = parseUserNumericInput(document.getElementById('preview-kcal').value, false);
    const proP = parseUserNumericInput(document.getElementById('preview-pro').value, true);
    const carbP = parseUserNumericInput(document.getElementById('preview-carb').value, true);
    const fatP = parseUserNumericInput(document.getElementById('preview-fat').value, true);
    if (!kcalP.ok || !proP.ok || !carbP.ok || !fatP.ok) {
      showToast('營養素或熱量格式錯誤（不可為負數）', 'error');
      return;
    }

    const cat = normalizeCategory(document.getElementById('preview-category').value);
    const photoSrc = previewPhotoDataUrl;
    const mealId = generateUUID();
    const entry = {
      id: mealId,
      name,
      category: cat === '__cardio__' ? '點心' : cat,
      kcal: kcalP.value,
      pro: proP.value,
      carb: carbP.value,
      fat: fatP.value,
      hasPhoto: Boolean(photoSrc),
      updatedAt: Date.now()
    };

    const prevListSnapshot = appState.recordsByDate[targetDate]
      ? appState.recordsByDate[targetDate].map((r) => ({ ...r }))
      : null;

    setAiConfirmSaving(true);
    try {
      let compressedBlob = null;
      let photoFailed = false;
      if (photoSrc) {
        try {
          compressedBlob = await compressImageToPhotoBlob(photoSrc);
        } catch {
          photoFailed = true;
          entry.hasPhoto = false;
        }
      }

      if (!appState.recordsByDate[targetDate]) appState.recordsByDate[targetDate] = [];
      appState.recordsByDate[targetDate].push(entry);

      if (!persistState()) {
        if (prevListSnapshot) appState.recordsByDate[targetDate] = prevListSnapshot;
        else delete appState.recordsByDate[targetDate];
        return;
      }

      if (compressedBlob) {
        const putRes = await idbPutPhoto(mealId, compressedBlob);
        if (!putRes.ok) {
          photoFailed = true;
          entry.hasPhoto = false;
          persistState();
        }
      }

      document.getElementById('ai-text-input').value = '';
      clearSelectedPhoto();
      previewItems = [];
      document.getElementById('ai-preview-card').classList.add('hidden');
      if (photoFailed) {
        showToast('已儲存餐點文字，但無法儲存照片至本機資料庫', 'error');
      } else {
        showToast('已加入今日紀錄');
      }
      renderAll();
    } finally {
      setAiConfirmSaving(false);
    }
  }

  // -------------------- Canvas 每日紀錄圖卡 --------------------
  function wrapTextCJK(ctx, text, maxWidth) {
    const lines = [];
    let line = '';
    for (const ch of String(text)) {
      const test = line + ch;
      if (ctx.measureText(test).width > maxWidth && line.length > 0) {
        lines.push(line);
        line = ch;
      } else {
        line = test;
      }
    }
    if (line) lines.push(line);
    return lines.length ? lines : [''];
  }

  function generateDailyCard() {
    const totals = calcDayTotals(selectedDate);
    const eff = getEffectiveGoals(selectedDate);
    const g = appState.goals;
    const records = appState.recordsByDate[selectedDate] || [];

    const logicalW = 750;
    const padX = 40;
    const contentW = logicalW - padX * 2;
    const innerPad = 24;
    const textMaxW = contentW - innerPad * 2;

    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    const fontFamily = '-apple-system, BlinkMacSystemFont, "PingFang TC", "Noto Sans TC", sans-serif';

    // 預先計算折行與高度
    const itemBlocks = [];
    ctx.font = `500 22px ${fontFamily}`;
    for (const cat of CATEGORIES) {
      const list = records.filter((r) => r.category === cat);
      if (list.length === 0) continue;
      const rows = list.map((r) => {
        const titleLines = wrapTextCJK(ctx, r.name, textMaxW - 140);
        return { item: r, titleLines };
      });
      itemBlocks.push({ cat, rows });
    }

    let totalH = 44 + 68 + 20 + 210 + 24; // top + header + gap + summary card + gap
    if (itemBlocks.length === 0) {
      totalH += 110;
    } else {
      for (const blk of itemBlocks) {
        totalH += 36;
        for (const row of blk.rows) {
          totalH += 20 + row.titleLines.length * 30 + 28 + 16;
        }
        totalH += 20;
      }
    }
    totalH += 40;

    let dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (totalH > 1800) dpr = 1;
    if (totalH > 4096) totalH = 4096;

    canvas.width = logicalW * dpr;
    canvas.height = totalH * dpr;
    ctx.scale(dpr, dpr);

    // 背景
    ctx.fillStyle = '#F8F9FA';
    ctx.fillRect(0, 0, logicalW, totalH);

    // 標題列
    let y = 52;
    ctx.fillStyle = '#1A1A1A';
    ctx.font = `600 30px ${fontFamily}`;
    ctx.fillText(`每日熱量紀錄・${selectedDate}`, padX, y);
    y += 30;
    ctx.fillStyle = '#6B7280';
    ctx.font = `400 18px ${fontFamily}`;
    const modeDesc = eff.isDynamic
      ? `動態紅線 ${formatInt(eff.calMax)} kcal（BMR ${formatInt(eff.bmr)} + 運動 ${formatInt(eff.active)} - 赤字 ${formatInt(eff.deficit)}）`
      : `固定上限 ${formatInt(eff.calMax)} kcal`;
    ctx.fillText(modeDesc, padX, y);
    y += 28;

    // 總覽卡片
    const sumH = 200;
    ctx.fillStyle = '#FFFFFF';
    ctx.strokeStyle = '#E5E7EB';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(padX, y, contentW, sumH, 16);
    ctx.fill();
    ctx.stroke();

    const diff = eff.calMax - totals.kcal;
    ctx.fillStyle = '#6B7280';
    ctx.font = `500 18px ${fontFamily}`;
    ctx.fillText('已攝取熱量', padX + innerPad, y + 38);
    ctx.fillText(diff >= 0 ? '剩餘可用' : '超出紅線', padX + contentW / 2, y + 38);

    ctx.fillStyle = '#1A1A1A';
    ctx.font = `600 38px ${fontFamily}`;
    ctx.fillText(`${formatInt(totals.kcal)} kcal`, padX + innerPad, y + 86);

    ctx.fillStyle = diff >= 0 ? '#2563EB' : '#DC2626';
    ctx.fillText(`${diff >= 0 ? '' : '+'}${formatInt(Math.abs(diff))} kcal`, padX + contentW / 2, y + 86);

    // 分隔線
    ctx.strokeStyle = '#E5E7EB';
    ctx.beginPath();
    ctx.moveTo(padX + innerPad, y + 114);
    ctx.lineTo(padX + contentW - innerPad, y + 114);
    ctx.stroke();

    ctx.fillStyle = '#6B7280';
    ctx.font = `500 17px ${fontFamily}`;
    ctx.fillText(`蛋白質（目標 ${g.proMin}–${g.proMax}g）`, padX + innerPad, y + 144);
    ctx.fillText(`碳水（上限 ${g.carbTarget}g）`, padX + innerPad + 230, y + 144);
    ctx.fillText(`脂肪（上限 ${g.fatTarget}g）`, padX + innerPad + 430, y + 144);

    ctx.fillStyle = '#1A1A1A';
    ctx.font = `600 22px ${fontFamily}`;
    ctx.fillText(`${format1(totals.pro)} g`, padX + innerPad, y + 178);
    ctx.fillStyle = totals.carb > g.carbTarget ? '#DC2626' : '#1A1A1A';
    ctx.fillText(`${format1(totals.carb)} g`, padX + innerPad + 230, y + 178);
    ctx.fillStyle = totals.fat > g.fatTarget ? '#DC2626' : '#1A1A1A';
    ctx.fillText(`${format1(totals.fat)} g`, padX + innerPad + 430, y + 178);

    y += sumH + 28;

    // 餐點明細
    if (itemBlocks.length === 0) {
      ctx.fillStyle = '#FFFFFF';
      ctx.strokeStyle = '#E5E7EB';
      ctx.beginPath();
      ctx.roundRect(padX, y, contentW, 90, 14);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#6B7280';
      ctx.font = `400 20px ${fontFamily}`;
      ctx.fillText('當日無飲食紀錄', padX + innerPad, y + 52);
    } else {
      for (const blk of itemBlocks) {
        if (y > totalH - 60) break;
        ctx.fillStyle = '#6B7280';
        ctx.font = `600 18px ${fontFamily}`;
        ctx.fillText(blk.cat, padX, y + 20);
        y += 32;

        let boxH = 12;
        for (const row of blk.rows) {
          boxH += row.titleLines.length * 30 + 44;
        }
        ctx.fillStyle = '#FFFFFF';
        ctx.strokeStyle = '#E5E7EB';
        ctx.beginPath();
        ctx.roundRect(padX, y, contentW, boxH, 14);
        ctx.fill();
        ctx.stroke();

        let ry = y + 32;
        for (let idx = 0; idx < blk.rows.length; idx++) {
          const { item, titleLines } = blk.rows[idx];
          if (ry > totalH - 40) break;

          ctx.fillStyle = '#1A1A1A';
          ctx.font = `500 22px ${fontFamily}`;
          for (let li = 0; li < titleLines.length; li++) {
            ctx.fillText(titleLines[li], padX + innerPad, ry + li * 30);
          }

          ctx.textAlign = 'right';
          ctx.font = `600 22px ${fontFamily}`;
          ctx.fillText(`${formatInt(item.kcal)} kcal`, padX + contentW - innerPad, ry);
          ctx.textAlign = 'left';

          ry += titleLines.length * 30 + 2;
          ctx.fillStyle = '#6B7280';
          ctx.font = `400 17px ${fontFamily}`;
          ctx.fillText(
            `P ${format1(item.pro)}g  ・  C ${format1(item.carb)}g  ・  F ${format1(item.fat)}g`,
            padX + innerPad,
            ry + 4
          );
          ry += 38;

          if (idx < blk.rows.length - 1) {
            ctx.strokeStyle = '#E5E7EB';
            ctx.beginPath();
            ctx.moveTo(padX + innerPad, ry - 16);
            ctx.lineTo(padX + contentW - innerPad, ry - 16);
            ctx.stroke();
          }
        }
        y += boxH + 20;
      }
    }

    canvas.toBlob((blob) => {
      canvas.width = 0;
      canvas.height = 0;
      if (!blob) {
        showToast('圖卡產出失敗，請再試一次', 'error');
        return;
      }
      if (currentCardBlobUrl) URL.revokeObjectURL(currentCardBlobUrl);
      currentCardBlobUrl = URL.createObjectURL(blob);
      currentCardFile = new File([blob], `calorie-${selectedDate}.png`, { type: 'image/png' });
      document.getElementById('card-preview-img').src = currentCardBlobUrl;
      openModal('modal-card-preview');
    }, 'image/png');
  }

  async function shareOrDownloadCard() {
    if (!currentCardFile || !currentCardBlobUrl) return;
    if (typeof navigator.canShare === 'function' && navigator.canShare({ files: [currentCardFile] })) {
      try {
        await navigator.share({ files: [currentCardFile], title: `每日熱量紀錄 ${selectedDate}` });
      } catch (err) {
        if (err && err.name !== 'AbortError') {
          showToast('分享失敗，請長按圖片儲存', 'error');
        }
      }
      return;
    }
    const a = document.createElement('a');
    a.href = currentCardBlobUrl;
    a.download = `calorie-${selectedDate}.png`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  // -------------------- 設定與匯入匯出 --------------------
  function openSettingsModal() {
    const g = appState.goals;
    document.getElementById('set-use-dynamic').checked = g.useDynamicLimit;
    document.getElementById('set-bmr').value = String(g.bmr);
    document.getElementById('set-deficit').value = String(g.deficit);
    document.getElementById('set-cal-min').value = String(g.calMin);
    document.getElementById('set-cal-max').value = String(g.calMax);
    document.getElementById('set-pro-min').value = String(g.proMin);
    document.getElementById('set-pro-max').value = String(g.proMax);
    document.getElementById('set-carb-target').value = String(g.carbTarget);
    document.getElementById('set-fat-target').value = String(g.fatTarget);
    document.getElementById('set-api-key').value = getApiKey();
    const ghTokenRes = safeGetItem(GH_TOKEN_STORAGE);
    const ghGistRes = safeGetItem(GH_GIST_STORAGE);
    const lastSyncRes = safeGetItem(GH_LAST_SYNC_STORAGE);
    document.getElementById('set-gh-token').value = (ghTokenRes.ok && ghTokenRes.value) || '';
    document.getElementById('set-gh-gist-id').value = (ghGistRes.ok && ghGistRes.value) || '';
    document.getElementById('sync-last-time').textContent = (lastSyncRes.ok && lastSyncRes.value) ? `上次同步 ${lastSyncRes.value}` : '尚未同步';
    document.getElementById('export-fallback-wrap').classList.add('hidden');
    document.getElementById('import-json-text').value = '';
    openModal('modal-settings');
  }

  function saveSettingsModal() {
    if (!ensureWritable()) return;

    const parseIntField = (id, min, label) => {
      const p = parseUserNumericInput(document.getElementById(id).value, false);
      if (!p.ok || p.value < min) {
        showToast(`${label} 需為不小於 ${min} 的整數`, 'error');
        return null;
      }
      return p.value;
    };

    const bmr = parseIntField('set-bmr', 800, '基礎代謝 BMR');
    if (bmr === null) return;
    const deficit = parseIntField('set-deficit', 0, '每日目標赤字');
    if (deficit === null) return;
    const calMin = parseIntField('set-cal-min', 700, '固定熱量下限');
    if (calMin === null) return;
    const calMax = parseIntField('set-cal-max', 700, '固定熱量上限');
    if (calMax === null) return;
    if (calMin > calMax) {
      showToast('固定熱量下限不可大於上限', 'error');
      return;
    }
    const proMin = parseIntField('set-pro-min', 1, '蛋白質下限');
    if (proMin === null) return;
    const proMax = parseIntField('set-pro-max', 1, '蛋白質上限');
    if (proMax === null) return;
    if (proMin > proMax) {
      showToast('蛋白質下限不可大於上限', 'error');
      return;
    }
    const carbTarget = parseIntField('set-carb-target', 1, '碳水上限');
    if (carbTarget === null) return;
    const fatTarget = parseIntField('set-fat-target', 1, '脂肪上限');
    if (fatTarget === null) return;

    const rawKey = sanitizeApiKey(document.getElementById('set-api-key').value);
    if (rawKey && !isValidAsciiKey(rawKey)) {
      showToast('API Key 格式錯誤（僅可含英數字與半形符號）', 'error');
      return;
    }

    if (rawKey) safeSetItem(API_KEY_STORAGE, rawKey);
    else safeRemoveItem(API_KEY_STORAGE);

    const ghToken = sanitizeApiKey(document.getElementById('set-gh-token').value);
    if (ghToken && !isValidAsciiKey(ghToken)) {
      showToast('GitHub Token 格式錯誤', 'error');
      return;
    }
    const ghGistId = sanitizeApiKey(document.getElementById('set-gh-gist-id').value);
    if (ghToken) safeSetItem(GH_TOKEN_STORAGE, ghToken);
    else safeRemoveItem(GH_TOKEN_STORAGE);
    if (ghGistId) safeSetItem(GH_GIST_STORAGE, ghGistId);
    else safeRemoveItem(GH_GIST_STORAGE);

    appState.goals = {
      useDynamicLimit: document.getElementById('set-use-dynamic').checked,
      bmr,
      deficit,
      calMin,
      calMax,
      proMin,
      proMax,
      carbTarget,
      fatTarget
    };

    if (persistState()) {
      closeModal('modal-settings');
      showToast('已儲存設定');
      renderAll();
    }
  }

  function buildExportPayload() {
    return JSON.stringify({
      updatedAt: appState.updatedAt || Date.now(),
      goals: appState.goals,
      activeKcalByDate: appState.activeKcalByDate,
      recordsByDate: appState.recordsByDate,
      favorites: appState.favorites,
      hiddenFavorites: appState.hiddenFavorites,
      deletedIds: appState.deletedIds || {},
      notesByDate: appState.notesByDate || {},
      trendNotesByDate: appState.trendNotesByDate || {}
    }, null, 2);
  }

  // -------------------- 每日進食總結評語 --------------------
  function renderNoteRuleSummary() {
    const el = document.getElementById('note-rule-summary');
    const totals = calcDayTotals(selectedDate);
    if (totals.count === 0) {
      el.textContent = '今日尚未記錄餐點。';
      return;
    }
    const eff = getEffectiveGoals(selectedDate);
    const diff = eff.calMax - totals.kcal;
    const parts = [];

    if (diff < 0) {
      parts.push(`熱量已超出紅線 ${formatInt(Math.abs(diff))} kcal`);
    } else if (diff <= 150) {
      parts.push(`熱量接近紅線（剩餘 ${formatInt(diff)} kcal）`);
    } else {
      parts.push(`熱量控制中（尚餘 ${formatInt(diff)} kcal）`);
    }

    if (totals.pro < eff.proMin) {
      const gap = round1(eff.proMin - totals.pro);
      parts.push(`蛋白質尚差 ${format1(gap)} g 達標`);
    } else {
      parts.push('蛋白質已達標');
    }

    if (totals.carb > eff.carbTarget || totals.fat > eff.fatTarget) {
      parts.push('碳水／脂肪超出上限');
    }

    el.textContent = `${parts.join('；')}。`;
  }

  function syncNoteInputFromState() {
    const area = document.getElementById('note-textarea');
    const saved = appState.notesByDate && appState.notesByDate[selectedDate]
      ? appState.notesByDate[selectedDate].text
      : '';
    area.value = saved;
    document.getElementById('note-draft-hint').classList.add('hidden');
  }

  function updateNoteDraftHint() {
    const saved = appState.notesByDate && appState.notesByDate[selectedDate]
      ? appState.notesByDate[selectedDate].text.trim()
      : '';
    const current = document.getElementById('note-textarea').value.trim();
    document.getElementById('note-draft-hint').classList.toggle('hidden', current === saved);
  }

  function setNoteAiBusy(busy) {
    isNoteAiBusy = busy;
    document.getElementById('note-textarea').disabled = busy;
    document.getElementById('btn-save-note').disabled = busy;
    document.getElementById('btn-ai-daily-note').disabled = busy;
    document.getElementById('btn-ai-daily-note').textContent = busy ? '生成中...' : 'AI 生成今日評語';
    if (!busy) updateNoteAiAvailabilityUI();
  }

  function updateNoteAiAvailabilityUI() {
    const btn = document.getElementById('btn-ai-daily-note');
    const hint = document.getElementById('note-ai-hint');
    if (isNoteAiBusy) {
      btn.disabled = true;
      btn.textContent = '生成中...';
      hint.classList.add('hidden');
      return;
    }
    btn.textContent = 'AI 生成今日評語';
    const records = appState.recordsByDate[selectedDate] || [];
    if (records.length === 0) {
      btn.disabled = true;
      hint.textContent = '請先記錄至少一筆餐點，再生成今日進食評語。';
      hint.classList.remove('hidden');
      return;
    }
    if (navigator.onLine === false) {
      btn.disabled = true;
      hint.textContent = '目前為離線狀態，仍可手寫並儲存今日評語。';
      hint.classList.remove('hidden');
      return;
    }
    if (!getApiKey()) {
      btn.disabled = true;
      hint.textContent = '尚未設定 Gemini API Key，仍可手寫並儲存今日評語。';
      hint.classList.remove('hidden');
      return;
    }
    btn.disabled = false;
    hint.classList.add('hidden');
  }

  function abortNoteAi(reason) {
    if (noteAiAbortController) {
      noteAiAbortReason = reason;
      noteAiAbortController.abort();
    }
  }

  async function callGeminiDailyNote(targetDate) {
    const apiKey = getApiKey();
    if (!apiKey || !isValidAsciiKey(apiKey)) {
      throw new Error('Gemini API Key 無效，請至設定檢查');
    }

    noteAiAbortController = new AbortController();
    noteAiAbortReason = '';
    const timer = setTimeout(() => {
      noteAiAbortReason = 'timeout';
      if (noteAiAbortController) noteAiAbortController.abort();
    }, 25000);

    const records = appState.recordsByDate[targetDate] || [];
    const totals = calcDayTotals(targetDate);
    const eff = getEffectiveGoals(targetDate);
    const lines = records.map((r) => `- [${r.category}] ${r.name}：${r.kcal} kcal（P ${format1(r.pro)}g / C ${format1(r.carb)}g / F ${format1(r.fat)}g）`);

    const promptText = [
      `日期：${targetDate}`,
      `今日目標：熱量上限 ${eff.calMax} kcal（${eff.isDynamic ? '動態紅線' : '固定上限'}），蛋白質 ${eff.proMin}–${eff.proMax}g，碳水上限 ${eff.carbTarget}g，脂肪上限 ${eff.fatTarget}g`,
      `今日總計：熱量 ${totals.kcal} kcal，蛋白質 ${format1(totals.pro)}g，碳水 ${format1(totals.carb)}g，脂肪 ${format1(totals.fat)}g`,
      '餐點明細：',
      ...lines
    ].join('\n');

    const payload = {
      systemInstruction: {
        parts: [{
          text: [
            '你是台灣經驗豐富的減脂營養師，請用自然親切、專業務實的口吻分析使用者今日進食內容。',
            '請嚴格使用純文字分三段輸出（禁止 Markdown 粗體/標題符號與任何 Emoji），結構如下：',
            '① 今日亮點：（具體肯定今天吃得好的品項與熱量/蛋白質表現，1–2句）',
            '② 營養結構與油脂／碳水診斷：（點出哪一餐或哪個品項油脂/碳水偏高、蛋白質分配是否均勻，1–2句）',
            '③ 下一餐的具體替換建議：（依剩餘熱量與蛋白質額度，給出台灣常見外食或超商可直接執行的具體食物替換或搭配，1–2句）'
          ].join('\n')
        }]
      },
      contents: [{ role: 'user', parts: [{ text: promptText }] }],
      generationConfig: {
        responseMimeType: 'text/plain',
        thinkingConfig: { thinkingLevel: 'minimal' }
      }
    };

    try {
      const res = await fetch(GEMINI_ENDPOINT, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey
        },
        body: JSON.stringify(payload),
        signal: noteAiAbortController.signal
      });

      if (!res.ok) {
        if (res.status === 401 || res.status === 403) throw new Error('API Key 無效或無權限');
        if (res.status === 429) throw new Error('API 呼叫次數過多，請稍後再試');
        if (res.status === 404) throw new Error('找不到 Gemini 模型端點');
        if (res.status === 400) throw new Error('請求格式遭拒');
        throw new Error(`AI 服務異常 (${res.status})`);
      }

      const data = await res.json();
      if (data.promptFeedback && data.promptFeedback.blockReason) {
        throw new Error(`內容遭安全政策攔截 (${data.promptFeedback.blockReason})`);
      }
      const candidate = data.candidates && data.candidates[0];
      if (!candidate) throw new Error('AI 未回傳有效評語');
      if (candidate.finishReason && candidate.finishReason !== 'STOP') {
        throw new Error(`AI 回應未正常完成 (${candidate.finishReason})`);
      }

      const resParts = (candidate.content && candidate.content.parts) || [];
      const text = resParts
        .filter((p) => p && !p.thought && typeof p.text === 'string')
        .map((p) => p.text)
        .join('')
        .trim();

      if (!text) throw new Error('AI 未回傳評語文字');
      return text;
    } catch (err) {
      if (err && err.name === 'AbortError') {
        if (noteAiAbortReason === 'date_change' || noteAiAbortReason === 'reset') {
          throw new Error('__ABORTED_NOTE_AI__');
        }
        throw new Error('AI 生成評語逾時（超過 25 秒），請再試一次');
      }
      throw err;
    } finally {
      clearTimeout(timer);
      noteAiAbortController = null;
      noteAiAbortReason = '';
    }
  }

  async function handleAiDailyNote() {
    if (isNoteAiBusy || !ensureWritable()) return;
    const targetDate = selectedDate;
    const records = appState.recordsByDate[targetDate] || [];
    if (records.length === 0) {
      showToast('請先記錄至少一筆餐點', 'error');
      return;
    }

    setNoteAiBusy(true);
    let generatedText = '';
    try {
      generatedText = await callGeminiDailyNote(targetDate);
    } catch (err) {
      setNoteAiBusy(false);
      if (err && err.message !== '__ABORTED_NOTE_AI__') {
        showToast(err.message || 'AI 生成評語失敗', 'error');
      }
      return;
    }

    setNoteAiBusy(false);
    if (targetDate !== selectedDate) return;

    const area = document.getElementById('note-textarea');
    const existingTrimmed = area.value.trim();
    if (existingTrimmed && existingTrimmed !== generatedText) {
      const yes = await askConfirm('目前已有評語內容，確定要以新生成的 AI 評語覆蓋嗎？', '覆蓋評語');
      if (!yes || targetDate !== selectedDate) return;
    }

    if (!appState.notesByDate) appState.notesByDate = {};
    const prevNote = appState.notesByDate[targetDate] ? { ...appState.notesByDate[targetDate] } : undefined;
    appState.notesByDate[targetDate] = { text: generatedText, updatedAt: Date.now() };
    area.value = generatedText;

    if (!persistState()) {
      if (prevNote) appState.notesByDate[targetDate] = prevNote;
      else delete appState.notesByDate[targetDate];
      updateNoteDraftHint();
      return;
    }

    document.getElementById('note-draft-hint').classList.add('hidden');
    showToast('已生成並儲存今日評語');
  }

  function saveNote() {
    if (isNoteAiBusy || !ensureWritable()) return;
    const trimmed = document.getElementById('note-textarea').value.trim();
    if (!appState.notesByDate) appState.notesByDate = {};
    const existing = appState.notesByDate[selectedDate];

    if ((!existing && trimmed === '') || (existing && existing.text === trimmed)) {
      document.getElementById('note-textarea').value = trimmed;
      document.getElementById('note-draft-hint').classList.add('hidden');
      showToast('評語內容無異動');
      return;
    }

    const prevNote = existing ? { ...existing } : undefined;
    appState.notesByDate[selectedDate] = { text: trimmed, updatedAt: Date.now() };

    if (!persistState()) {
      if (prevNote) appState.notesByDate[selectedDate] = prevNote;
      else delete appState.notesByDate[selectedDate];
      updateNoteDraftHint();
      return;
    }

    document.getElementById('note-textarea').value = trimmed;
    document.getElementById('note-draft-hint').classList.add('hidden');
    showToast(trimmed ? '已儲存今日評語' : '已清除今日評語');
  }

  // -------------------- 三日趨勢 AI 營養師診斷（手動觸發） --------------------
  function renderTrendNoteCard() {
    const existing = appState.trendNotesByDate && appState.trendNotesByDate[selectedDate];
    const hasText = Boolean(existing && existing.text && existing.text.trim());
    document.getElementById('trend-note-status-badge').textContent = hasText ? '今日已分析' : '尚未分析';
    document.getElementById('trend-note-body').textContent = hasText
      ? existing.text
      : '點擊下方按鈕，由 AI 營養師為您總結近三日熱量波動與調整建議。';
  }

  function setTrendAiBusy(busy) {
    isTrendAiBusy = busy;
    const btn = document.getElementById('btn-ai-trend-note');
    btn.disabled = busy;
    btn.textContent = busy ? '分析中...' : 'AI 分析近三日趨勢';
    if (!busy) updateTrendAiAvailabilityUI();
  }

  function updateTrendAiAvailabilityUI() {
    const btn = document.getElementById('btn-ai-trend-note');
    const hint = document.getElementById('trend-ai-hint');
    if (isTrendAiBusy) {
      btn.disabled = true;
      btn.textContent = '分析中...';
      hint.classList.add('hidden');
      return;
    }
    btn.textContent = 'AI 分析近三日趨勢';
    const dates = [shiftDateISO(selectedDate, -2), shiftDateISO(selectedDate, -1), selectedDate];
    const hasAnyMeal = dates.some((d) => (appState.recordsByDate[d] || []).length > 0);
    if (!hasAnyMeal) {
      btn.disabled = true;
      hint.textContent = '近三日尚無飲食紀錄，請先記錄餐點後再分析。';
      hint.classList.remove('hidden');
      return;
    }
    if (navigator.onLine === false) {
      btn.disabled = true;
      hint.textContent = '目前為離線狀態，無法進行 AI 趨勢分析。';
      hint.classList.remove('hidden');
      return;
    }
    if (!getApiKey()) {
      btn.disabled = true;
      hint.textContent = '尚未設定 Gemini API Key，請至右上角「設定」填入。';
      hint.classList.remove('hidden');
      return;
    }
    btn.disabled = false;
    hint.classList.add('hidden');
  }

  function abortTrendAi(reason) {
    if (trendAiAbortController) {
      trendAiAbortReason = reason;
      trendAiAbortController.abort();
    }
  }

  async function callGeminiTrendNote(targetDate) {
    const apiKey = getApiKey();
    if (!apiKey || !isValidAsciiKey(apiKey)) {
      throw new Error('Gemini API Key 無效，請至設定檢查');
    }

    trendAiAbortController = new AbortController();
    trendAiAbortReason = '';
    const timer = setTimeout(() => {
      trendAiAbortReason = 'timeout';
      if (trendAiAbortController) trendAiAbortController.abort();
    }, 25000);

    const dates = [shiftDateISO(targetDate, -2), shiftDateISO(targetDate, -1), targetDate];
    const daySummaries = dates.map((d) => {
      const records = appState.recordsByDate[d] || [];
      const totals = calcDayTotals(d);
      const eff = getEffectiveGoals(d);
      if (records.length === 0) return `${d}：無飲食紀錄（紅線上限 ${eff.calMax} kcal）`;
      const names = records.map((r) => `${r.name}(${r.kcal})`).join('、');
      return `${d}：攝取 ${totals.kcal}/${eff.calMax} kcal（運動 ${eff.active}）、P ${format1(totals.pro)}g / C ${format1(totals.carb)}g / F ${format1(totals.fat)}g｜餐點：${names}`;
    });

    const payload = {
      systemInstruction: {
        parts: [{
          text: [
            '你是台灣經驗豐富的減脂營養師。請根據使用者近三日的熱量、運動與三大營養素趨勢，用繁體中文（台灣慣用語）產出純文字分析（禁止 Markdown 符號與 Emoji）。',
            '請分兩段簡潔回覆：',
            '① 三日節奏總評：（評估這三天的熱量波動、累積赤字與蛋白質穩定度，2句）',
            '② 接下來 1–2 天調整方向：（給出具體飲食或碳水/油脂平衡建議，1–2句）'
          ].join('\n')
        }]
      },
      contents: [{ role: 'user', parts: [{ text: `近三日紀錄（${dates[0]} ～ ${dates[2]}）：\n${daySummaries.join('\n')}` }] }],
      generationConfig: {
        responseMimeType: 'text/plain',
        thinkingConfig: { thinkingLevel: 'minimal' }
      }
    };

    try {
      const res = await fetch(GEMINI_ENDPOINT, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey
        },
        body: JSON.stringify(payload),
        signal: trendAiAbortController.signal
      });
      if (!res.ok) {
        if (res.status === 401 || res.status === 403) throw new Error('API Key 無效或無權限');
        if (res.status === 429) throw new Error('API 呼叫次數過多，請稍後再試');
        if (res.status === 404) throw new Error('找不到 Gemini 模型端點');
        if (res.status === 400) throw new Error('請求格式遭拒');
        throw new Error(`AI 服務異常 (${res.status})`);
      }
      const data = await res.json();
      if (data.promptFeedback && data.promptFeedback.blockReason) {
        throw new Error(`內容遭安全政策攔截 (${data.promptFeedback.blockReason})`);
      }
      const candidate = data.candidates && data.candidates[0];
      if (!candidate) throw new Error('AI 未回傳有效結果');
      if (candidate.finishReason && candidate.finishReason !== 'STOP') {
        throw new Error(`AI 回應未正常完成 (${candidate.finishReason})`);
      }
      const resParts = (candidate.content && candidate.content.parts) || [];
      const text = resParts
        .filter((p) => p && !p.thought && typeof p.text === 'string')
        .map((p) => p.text)
        .join('')
        .trim();
      if (!text) throw new Error('AI 未回傳趨勢建議');
      return text;
    } catch (err) {
      if (err && err.name === 'AbortError') {
        if (trendAiAbortReason === 'date_change' || trendAiAbortReason === 'reset') {
          throw new Error('__ABORTED_TREND_AI__');
        }
        throw new Error('AI 趨勢分析逾時（超過 25 秒），請再試一次');
      }
      throw err;
    } finally {
      clearTimeout(timer);
      trendAiAbortController = null;
      trendAiAbortReason = '';
    }
  }

  async function handleAiTrendNote() {
    if (isTrendAiBusy || !ensureWritable()) return;
    const targetDate = selectedDate;
    const existing = appState.trendNotesByDate && appState.trendNotesByDate[targetDate];
    if (existing && existing.text && existing.text.trim()) {
      const yes = await askConfirm('今日已分析過近三日趨勢，確定要重新呼叫 API 並覆蓋嗎？', '重新分析趨勢');
      if (!yes || targetDate !== selectedDate) return;
    }

    setTrendAiBusy(true);
    let resultText = '';
    try {
      resultText = await callGeminiTrendNote(targetDate);
    } catch (err) {
      setTrendAiBusy(false);
      if (err && err.message !== '__ABORTED_TREND_AI__') {
        showToast(err.message || 'AI 趨勢分析失敗', 'error');
      }
      return;
    }

    setTrendAiBusy(false);
    if (targetDate !== selectedDate) return;

    if (!appState.trendNotesByDate) appState.trendNotesByDate = {};
    const prev = appState.trendNotesByDate[targetDate] ? { ...appState.trendNotesByDate[targetDate] } : undefined;
    appState.trendNotesByDate[targetDate] = { text: resultText, updatedAt: Date.now() };

    if (!persistState()) {
      if (prev) appState.trendNotesByDate[targetDate] = prev;
      else delete appState.trendNotesByDate[targetDate];
      return;
    }

    renderTrendNoteCard();
    showToast('已完成三日趨勢分析');
  }

  // -------------------- GitHub Gist 跨裝置同步 --------------------
  function mergeSyncStates(local, remote) {
    const mergedDeleted = { ...(local.deletedIds || {}) };
    for (const [id, ts] of Object.entries(remote.deletedIds || {})) {
      if (!mergedDeleted[id] || ts > mergedDeleted[id]) {
        mergedDeleted[id] = ts;
      }
    }

    const allDates = new Set([
      ...Object.keys(local.recordsByDate || {}),
      ...Object.keys(remote.recordsByDate || {})
    ]);
    const mergedRecords = {};
    for (const d of allDates) {
      const byId = new Map();
      for (const r of (remote.recordsByDate[d] || [])) {
        byId.set(r.id, r);
      }
      for (const r of (local.recordsByDate[d] || [])) {
        const existing = byId.get(r.id);
        if (!existing || (r.updatedAt || 0) >= (existing.updatedAt || 0)) {
          byId.set(r.id, r);
        }
      }
      const list = [];
      for (const r of byId.values()) {
        const delTs = mergedDeleted[r.id] || 0;
        if (delTs > 0 && delTs >= (r.updatedAt || 0)) continue;
        list.push(r);
      }
      if (list.length > 0) mergedRecords[d] = list;
    }

    const remoteNewer = (remote.updatedAt || 0) > (local.updatedAt || 0);
    const mergedActive = remoteNewer
      ? { ...local.activeKcalByDate, ...remote.activeKcalByDate }
      : { ...remote.activeKcalByDate, ...local.activeKcalByDate };

    const mergedNotes = {};
    const allNoteDates = new Set([
      ...Object.keys(local.notesByDate || {}),
      ...Object.keys(remote.notesByDate || {})
    ]);
    for (const d of allNoteDates) {
      const ln = local.notesByDate ? local.notesByDate[d] : undefined;
      const rn = remote.notesByDate ? remote.notesByDate[d] : undefined;
      if (ln && !rn) mergedNotes[d] = { ...ln };
      else if (!ln && rn) mergedNotes[d] = { ...rn };
      else if (ln && rn) {
        mergedNotes[d] = (ln.updatedAt || 0) >= (rn.updatedAt || 0) ? { ...ln } : { ...rn };
      }
    }

    const mergedTrendNotes = {};
    const allTrendDates = new Set([
      ...Object.keys(local.trendNotesByDate || {}),
      ...Object.keys(remote.trendNotesByDate || {})
    ]);
    for (const d of allTrendDates) {
      const ln = local.trendNotesByDate ? local.trendNotesByDate[d] : undefined;
      const rn = remote.trendNotesByDate ? remote.trendNotesByDate[d] : undefined;
      if (ln && !rn) mergedTrendNotes[d] = { ...ln };
      else if (!ln && rn) mergedTrendNotes[d] = { ...rn };
      else if (ln && rn) {
        mergedTrendNotes[d] = (ln.updatedAt || 0) >= (rn.updatedAt || 0) ? { ...ln } : { ...rn };
      }
    }

    return {
      initialized: true,
      updatedAt: Date.now(),
      goals: remoteNewer ? { ...remote.goals } : { ...local.goals },
      activeKcalByDate: mergedActive,
      recordsByDate: mergedRecords,
      favorites: remoteNewer ? [...remote.favorites] : [...local.favorites],
      hiddenFavorites: Array.from(new Set([...(local.hiddenFavorites || []), ...(remote.hiddenFavorites || [])])),
      deletedIds: mergedDeleted,
      notesByDate: mergedNotes,
      trendNotesByDate: mergedTrendNotes
    };
  }

  async function syncWithGitHubGist(mode) {
    if (mode !== 'pull' && !ensureWritable()) return;
    if (navigator.onLine === false) {
      showToast('目前為離線狀態，無法連線 GitHub 同步', 'error');
      return;
    }

    const token = sanitizeApiKey(document.getElementById('set-gh-token').value);
    let gistId = sanitizeApiKey(document.getElementById('set-gh-gist-id').value);
    if (!token || !isValidAsciiKey(token)) {
      showToast('請先輸入有效的 GitHub Token（需含 gist 權限）', 'error');
      return;
    }

    if (mode === 'pull') {
      const yes = await askConfirm('確定要用雲端 Gist 的資料覆蓋本機嗎？', '確認從雲端覆蓋');
      if (!yes) return;
    } else if (mode === 'push' && gistId) {
      const yes = await askConfirm('確定要用本機資料強制覆蓋雲端 Gist 嗎？', '確認覆蓋雲端');
      if (!yes) return;
    }

    const btns = ['btn-gist-sync', 'btn-gist-pull', 'btn-gist-push'].map((id) => document.getElementById(id));
    btns.forEach((b) => { b.disabled = true; });

    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json'
    };

    try {
      // 若未填 Gist ID，先自動搜尋帳號內既有的 calorie_tracker_sync.json
      if (!gistId) {
        const listRes = await fetch('https://api.github.com/gists?per_page=100', { headers });
        if (!listRes.ok) throw new Error(`搜尋既有 Gist 失敗 (${listRes.status})`);
        const gists = await listRes.json();
        const found = Array.isArray(gists)
          ? gists.find((g) => g && g.files && g.files[GIST_FILENAME])
          : null;
        if (found) {
          gistId = found.id;
          document.getElementById('set-gh-gist-id').value = gistId;
        } else if (mode === 'pull') {
          throw new Error('找不到雲端備份 Gist，請先在另一台裝置同步或填入 Gist ID');
        }
      }

      let remoteState = null;
      if (gistId && mode !== 'push') {
        const res = await fetch(`https://api.github.com/gists/${gistId}`, { headers });
        if (!res.ok) throw new Error(`讀取 Gist 失敗 (${res.status})`);
        const gist = await res.json();
        const fileObj = gist.files && gist.files[GIST_FILENAME];
        if (fileObj && fileObj.content) {
          const parsed = JSON.parse(fileObj.content);
          const norm = normalizeStateData(parsed, appState, true);
          if (!norm.ok) throw new Error(norm.error || '雲端資料格式錯誤');
          remoteState = norm.state;
        }
      }

      if (mode === 'pull') {
        if (!remoteState) throw new Error('雲端 Gist 內沒有有效的備份檔案');
        abortNoteAi('reset');
        abortTrendAi('reset');
        isReadOnlyMode = false;
        corruptRawString = '';
        safeRemoveItem(CORRUPT_BACKUP_KEY);
        appState = remoteState;
        if (!persistState()) return;
        await cleanupOrphanPhotos();
      } else {
        if (mode === 'merge') {
          abortNoteAi('reset');
          abortTrendAi('reset');
        }
        const nextState = (mode === 'merge' && remoteState)
          ? mergeSyncStates(appState, remoteState)
          : { ...appState, updatedAt: Date.now() };
        appState = nextState;
        if (!persistState()) return;
        if (mode === 'merge') await cleanupOrphanPhotos();

        const bodyPayload = {
          description: 'Daily Calorie Tracker Sync Data',
          files: {
            [GIST_FILENAME]: { content: buildExportPayload() }
          }
        };

        if (gistId) {
          const patchRes = await fetch(`https://api.github.com/gists/${gistId}`, {
            method: 'PATCH',
            headers,
            body: JSON.stringify(bodyPayload)
          });
          if (!patchRes.ok) throw new Error(`更新 Gist 失敗 (${patchRes.status})`);
        } else {
          const createRes = await fetch('https://api.github.com/gists', {
            method: 'POST',
            headers,
            body: JSON.stringify({ ...bodyPayload, public: false })
          });
          if (!createRes.ok) throw new Error(`建立私人 Gist 失敗 (${createRes.status})`);
          const created = await createRes.json();
          gistId = created.id;
          document.getElementById('set-gh-gist-id').value = gistId;
        }
      }

      safeSetItem(GH_TOKEN_STORAGE, token);
      if (gistId) safeSetItem(GH_GIST_STORAGE, gistId);
      const nowStr = new Date().toLocaleTimeString('zh-TW', { hour12: false });
      const syncLabel = `${getTodayISO()} ${nowStr}`;
      safeSetItem(GH_LAST_SYNC_STORAGE, syncLabel);
      document.getElementById('sync-last-time').textContent = `上次同步 ${syncLabel}`;

      syncActiveInputFromState();
      syncNoteInputFromState();
      renderAll();
      showToast(mode === 'pull' ? '已從雲端還原資料' : 'GitHub 雲端同步完成');
    } catch (err) {
      showToast(err.message || '雲端同步失敗', 'error');
    } finally {
      btns.forEach((b) => { b.disabled = false; });
    }
  }

  async function handleExportFile() {
    if (isReadOnlyMode) {
      showToast('唯讀模式請改用頁首橫幅「匯出損毀備份」', 'error');
      return;
    }
    const jsonText = buildExportPayload();
    const filename = `calorie-backup-${getTodayISO()}.json`;
    const file = new File([jsonText], filename, { type: 'application/json' });

    if (typeof navigator.canShare === 'function' && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: '熱量紀錄備份' });
        return;
      } catch (err) {
        if (err && err.name === 'AbortError') return;
      }
    }

    const blob = new Blob([jsonText], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function handleCopyJson(textOverride = null) {
    if (!textOverride && isReadOnlyMode) {
      showToast('唯讀模式請改用頁首橫幅「匯出損毀備份」', 'error');
      return;
    }
    const jsonText = textOverride ?? buildExportPayload();
    try {
      await navigator.clipboard.writeText(jsonText);
      showToast('已複製 JSON 至剪貼簿');
    } catch {
      const wrap = document.getElementById('export-fallback-wrap');
      const area = document.getElementById('export-fallback-text');
      area.value = jsonText;
      wrap.classList.remove('hidden');
      area.focus();
      area.select();
      showToast('請手動全選複製下方文字');
    }
  }

  async function handleImportJsonString(rawText) {
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      showToast('JSON 語法解析失敗，請檢查內容', 'error');
      return;
    }

    const norm = normalizeStateData(parsed, appState, true);
    if (!norm.ok) {
      showToast(norm.error, 'error');
      return;
    }

    const yes = await askConfirm('匯入將覆蓋目前的飲食與運動紀錄，確定繼續嗎？', '確認匯入還原');
    if (!yes) return;

    abortNoteAi('reset');
    abortTrendAi('reset');
    isReadOnlyMode = false;
    corruptRawString = '';
    safeRemoveItem(CORRUPT_BACKUP_KEY);
    appState = norm.state;

    if (persistState()) {
      await cleanupOrphanPhotos();
      syncActiveInputFromState();
      syncNoteInputFromState();
      closeModal('modal-settings');
      const m = norm.meta;
      const notes = [];
      if (m.excludedCardio > 0) notes.push(`排除 ${m.excludedCardio} 筆舊版有氧條目`);
      if (m.skippedBadDays > 0 || m.skippedBadItems > 0) notes.push('已略過部分無效紀錄');
      if (m.favFormatWarn) notes.push('常用食物欄位格式錯誤已保留原值');
      showToast(notes.length ? `匯入成功（${notes.join('、')}）` : '匯入成功');
      renderAll();
    }
  }

  async function handleClearAllRecords() {
    if (!ensureWritable()) return;
    const yes = await askConfirm('確定要清空所有飲食紀錄、運動大卡與每日進食評語嗎？此動作無法復原。', '一鍵清空紀錄');
    if (!yes) return;
    abortNoteAi('reset');
    abortTrendAi('reset');
    appState.recordsByDate = {};
    appState.activeKcalByDate = {};
    const now = Date.now();
    if (isPlainObject(appState.notesByDate)) {
      for (const k of Object.keys(appState.notesByDate)) {
        appState.notesByDate[k] = { text: '', updatedAt: now };
      }
    }
    if (isPlainObject(appState.trendNotesByDate)) {
      for (const k of Object.keys(appState.trendNotesByDate)) {
        appState.trendNotesByDate[k] = { text: '', updatedAt: now };
      }
    }
    if (persistState()) {
      await idbClearAllPhotos();
      syncActiveInputFromState();
      syncNoteInputFromState();
      closeModal('modal-settings');
      showToast('已清空所有飲食、運動與評語紀錄');
      renderAll();
    }
  }

  // -------------------- Service Worker 註冊與更新 --------------------
  function initServiceWorker() {
    if (!('serviceWorker' in navigator)) return;

    const showUpdateBanner = (worker) => {
      swWaitingWorker = worker;
      document.getElementById('banner-sw-update').classList.remove('hidden');
    };

    navigator.serviceWorker.register('./sw.js').then((reg) => {
      if (reg.waiting && navigator.serviceWorker.controller) {
        showUpdateBanner(reg.waiting);
      }

      reg.addEventListener('updatefound', () => {
        const installing = reg.installing;
        if (!installing) return;
        installing.addEventListener('statechange', () => {
          if (installing.state === 'installed' && navigator.serviceWorker.controller) {
            showUpdateBanner(installing);
          }
        });
      });

      const checkUpdate = () => reg.update().catch(() => {});
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') checkUpdate();
      });
      window.addEventListener('pageshow', checkUpdate);
    }).catch(() => {});

    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (userRequestedUpdate && !swRefreshing) {
        swRefreshing = true;
        window.location.reload();
      }
    });
  }

  // -------------------- 事件綁定與啟動 --------------------
  function bindEvents() {
    // 頁首 SW 更新與唯讀降級橫幅
    document.getElementById('btn-sw-reload').addEventListener('click', () => {
      if (!swWaitingWorker) return;
      userRequestedUpdate = true;
      swWaitingWorker.postMessage({ type: 'SKIP_WAITING' });
    });

    document.getElementById('btn-export-corrupt').addEventListener('click', () => {
      const backupRes = safeGetItem(CORRUPT_BACKUP_KEY);
      const raw = corruptRawString || (backupRes.ok && backupRes.value) || '';
      openSettingsModal();
      handleCopyJson(raw || '（無可讀取的損毀原始字串）');
    });

    document.getElementById('btn-corrupt-import').addEventListener('click', openSettingsModal);

    document.getElementById('btn-corrupt-reset').addEventListener('click', async () => {
      const yes = await askConfirm('確定放棄損毀的本機資料並重置為空白狀態嗎？', '確認重置');
      if (!yes) return;
      abortNoteAi('reset');
      abortTrendAi('reset');
      isReadOnlyMode = false;
      corruptRawString = '';
      safeRemoveItem(CORRUPT_BACKUP_KEY);
      appState = createEmptyState();
      if (persistState()) {
        await idbClearAllPhotos();
        syncActiveInputFromState();
        syncNoteInputFromState();
        showToast('已重置為空白狀態');
        renderAll();
      }
    });

    // 日期切換
    const onDateChanged = (nextDate) => {
      if (isAiConfirmSaving || nextDate === selectedDate) return;
      selectedDate = nextDate;
      if (aiAbortController) {
        aiAbortReason = 'date_change';
        aiAbortController.abort();
      }
      abortNoteAi('date_change');
      abortTrendAi('date_change');
      syncActiveInputFromState();
      syncNoteInputFromState();
      renderAll();
    };

    document.getElementById('btn-prev-day').addEventListener('click', () => onDateChanged(shiftDateISO(selectedDate, -1)));
    document.getElementById('btn-next-day').addEventListener('click', () => onDateChanged(shiftDateISO(selectedDate, 1)));
    document.getElementById('date-picker').addEventListener('change', (e) => {
      const val = e.target.value;
      if (!isValidDateISO(val)) {
        e.target.value = selectedDate;
        return;
      }
      onDateChanged(val);
    });

    // 底部三頁導覽
    document.querySelectorAll('.nav-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.getAttribute('data-tab');
        if (!target || target === activeTab) return;
        activeTab = target;
        document.querySelectorAll('.nav-btn').forEach((b) => b.classList.toggle('active', b === btn));
        document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('hidden', p.id !== target));
        if (target === 'tab-favorites') renderFavoritesTab();
        if (target === 'tab-trend') renderTrendTab();
      });
    });

    // 動態紅線 TDEE
    document.getElementById('toggle-dynamic').addEventListener('change', (e) => {
      if (!ensureWritable()) {
        e.target.checked = appState.goals.useDynamicLimit;
        return;
      }
      appState.goals.useDynamicLimit = e.target.checked;
      if (persistState()) renderAll();
    });

    const activeInput = document.getElementById('input-active-kcal');
    activeInput.addEventListener('input', updateActiveDraftHint);

    document.getElementById('btn-apply-active').addEventListener('click', () => {
      if (!ensureWritable()) return;
      const p = parseUserNumericInput(activeInput.value, false);
      if (!p.ok) {
        showToast('運動大卡需為非負整數', 'error');
        return;
      }
      appState.activeKcalByDate[selectedDate] = p.value;
      activeInput.value = String(p.value);
      document.getElementById('active-draft-hint').classList.add('hidden');
      if (persistState()) {
        showToast('已更新今日運動大卡');
        renderAll();
      }
    });

    document.querySelectorAll('.quick-kcal-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (!ensureWritable()) return;
        const delta = Number(btn.getAttribute('data-add-kcal')) || 0;
        const p = parseUserNumericInput(activeInput.value, false);
        const base = p.ok ? p.value : roundInt(appState.activeKcalByDate[selectedDate] || 0);
        const nextVal = Math.max(0, base + delta);
        appState.activeKcalByDate[selectedDate] = nextVal;
        activeInput.value = String(nextVal);
        document.getElementById('active-draft-hint').classList.add('hidden');
        if (persistState()) renderAll();
      });
    });

    document.getElementById('btn-reset-active').addEventListener('click', () => {
      if (!ensureWritable()) return;
      appState.activeKcalByDate[selectedDate] = 0;
      activeInput.value = '0';
      document.getElementById('active-draft-hint').classList.add('hidden');
      if (persistState()) {
        showToast('已歸零今日運動大卡');
        renderAll();
      }
    });

    // AI 拍照與記帳
    const photoInput = document.getElementById('ai-photo-input');
    photoInput.addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      e.target.value = '';
      if (!file) return;
      try {
        const dataUrl = await compressImageToDataUrl(file);
        pendingPhotoDataUrl = dataUrl;
        if (!document.getElementById('ai-preview-card').classList.contains('hidden')) {
          previewPhotoDataUrl = dataUrl;
        }
        document.getElementById('ai-photo-preview-img').src = dataUrl;
        document.getElementById('ai-photo-preview-wrap').classList.remove('hidden');
      } catch {
        showToast('無法讀取該圖片格式，請改用 JPG/PNG 或文字描述', 'error');
      }
    });

    document.getElementById('btn-remove-photo').addEventListener('click', clearSelectedPhoto);
    document.getElementById('btn-ai-analyze').addEventListener('click', handleAiAnalyze);
    document.getElementById('btn-ai-recalc').addEventListener('click', handleAiRecalc);
    document.getElementById('btn-cancel-preview').addEventListener('click', () => {
      document.getElementById('ai-preview-card').classList.add('hidden');
      previewPhotoDataUrl = '';
      previewItems = [];
    });
    document.getElementById('btn-confirm-preview').addEventListener('click', confirmAiPreview);

    // 手動輸入與編輯（含照片上傳／移除）
    document.getElementById('btn-open-manual').addEventListener('click', () => openMealModal(selectedDate, null));
    document.getElementById('btn-save-meal').addEventListener('click', saveMealModal);
    document.getElementById('btn-delete-meal').addEventListener('click', deleteMealFromModal);

    document.getElementById('meal-photo-input').addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      e.target.value = '';
      if (!file) return;
      const token = ++modalPhotoToken;
      try {
        const blob = await compressImageToPhotoBlob(file);
        if (token !== modalPhotoToken) return;
        clearModalPhotoPreview();
        pendingModalBlob = blob;
        photoAction = 'replace';
        modalPreviewUrl = URL.createObjectURL(blob);
        document.getElementById('meal-photo-preview-img').src = modalPreviewUrl;
        document.getElementById('meal-photo-preview-wrap').classList.remove('hidden');
        document.getElementById('btn-meal-remove-photo').classList.remove('hidden');
      } catch {
        if (token !== modalPhotoToken) return;
        showToast('無法讀取該圖片格式，請改用 JPG/PNG', 'error');
      }
    });

    document.getElementById('btn-meal-remove-photo').addEventListener('click', () => {
      modalPhotoToken++;
      clearModalPhotoPreview();
      pendingModalBlob = null;
      photoAction = 'remove';
    });

    // 每日進食總結評語與三日趨勢診斷
    document.getElementById('note-textarea').addEventListener('input', updateNoteDraftHint);
    document.getElementById('btn-save-note').addEventListener('click', saveNote);
    document.getElementById('btn-ai-daily-note').addEventListener('click', handleAiDailyNote);
    document.getElementById('btn-ai-trend-note').addEventListener('click', handleAiTrendNote);

    // 圖卡預覽與分享
    document.getElementById('btn-generate-card').addEventListener('click', generateDailyCard);
    document.getElementById('btn-share-card').addEventListener('click', shareOrDownloadCard);

    // 常用食物庫
    document.getElementById('fav-target-category').addEventListener('change', (e) => {
      favTargetCategory = e.target.value;
    });
    document.querySelectorAll('#fav-multiplier-group .seg-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        favMultiplier = Number(btn.getAttribute('data-mult')) || 1;
        document.querySelectorAll('#fav-multiplier-group .seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
        renderFavoritesTab();
      });
    });
    document.getElementById('fav-search-input').addEventListener('input', (e) => {
      favSearchQuery = e.target.value;
      renderFavoritesTab();
    });
    document.getElementById('btn-open-fav-create').addEventListener('click', () => openFavModal(null));
    document.getElementById('btn-save-fav').addEventListener('click', saveFavModal);
    document.getElementById('btn-reset-hidden-favs').addEventListener('click', () => {
      if (!ensureWritable()) return;
      appState.hiddenFavorites = [];
      if (persistState()) {
        showToast('已恢復隱藏的歷史食物');
        renderFavoritesTab();
      }
    });

    // 設定彈窗與匯入匯出
    document.getElementById('btn-open-settings').addEventListener('click', openSettingsModal);
    document.getElementById('btn-save-settings').addEventListener('click', saveSettingsModal);
    document.getElementById('btn-export-file').addEventListener('click', handleExportFile);
    document.getElementById('btn-copy-json').addEventListener('click', () => handleCopyJson(null));

    document.getElementById('import-file-input').addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      e.target.value = '';
      if (!file) return;
      try {
        const text = await file.text();
        await handleImportJsonString(text);
      } catch {
        showToast('讀取檔案失敗', 'error');
      }
    });

    document.getElementById('btn-import-text').addEventListener('click', () => {
      const txt = document.getElementById('import-json-text').value.trim();
      if (!txt) {
        showToast('請先貼上備份 JSON 文字', 'error');
        return;
      }
      handleImportJsonString(txt);
    });

    document.getElementById('btn-request-clear-all').addEventListener('click', handleClearAllRecords);

    // GitHub Gist 雲端同步
    document.getElementById('btn-gist-sync').addEventListener('click', () => syncWithGitHubGist('merge'));
    document.getElementById('btn-gist-pull').addEventListener('click', () => syncWithGitHubGist('pull'));
    document.getElementById('btn-gist-push').addEventListener('click', () => syncWithGitHubGist('push'));

    // 彈窗關閉與雙層確認
    document.querySelectorAll('[data-close]').forEach((btn) => {
      btn.addEventListener('click', () => closeModal(btn.getAttribute('data-close')));
    });

    document.getElementById('btn-confirm-cancel').addEventListener('click', () => {
      closeModal('modal-confirm');
      if (confirmResolver) confirmResolver(false);
      confirmResolver = null;
    });
    document.getElementById('btn-confirm-ok').addEventListener('click', () => {
      closeModal('modal-confirm');
      if (confirmResolver) confirmResolver(true);
      confirmResolver = null;
    });

    // 連線狀態監聽
    window.addEventListener('online', () => {
      updateAiAvailabilityUI();
      updateNoteAiAvailabilityUI();
      updateTrendAiAvailabilityUI();
    });
    window.addEventListener('offline', () => {
      updateAiAvailabilityUI();
      updateNoteAiAvailabilityUI();
      updateTrendAiAvailabilityUI();
    });
  }

  function init() {
    loadInitialState();
    syncActiveInputFromState();
    syncNoteInputFromState();
    bindEvents();
    initServiceWorker();
    renderAll();
  }

  document.addEventListener('DOMContentLoaded', init);
})();
