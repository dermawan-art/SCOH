// SafeCore Occupational Health — Cloudflare Worker (versi Durable Object)
// Cocok dengan index.html & dashboard.html versi sinkron baru (tidak perlu diubah).
//
// Perubahan dibanding versi KV:
//  - Data disimpan di satu Durable Object (SQLite) yang memproses permintaan satu per satu,
//    sehingga dua orang yang menyimpan bersamaan TIDAK lagi saling menimpa.
//  - Data lama di KV (d:<kunci> / semua_data_scoh) otomatis disalin sekali ke Durable Object.
//    KV tidak dihapus (jadi cadangan).
//  - /api/sync-all WAJIB membawa kode akses karyawan (header X-SC-Key = secret EMPLOYEE_KEY)
//    atau login admin (dari situs sendiri). Percobaan gagal dibatasi lajunya.
//  - Seluruh /dashboard* dikunci Basic Auth (butuh "run_worker_first": true di wrangler.jsonc).
//  - Cadangan otomatis tiap hari (Cron Trigger) ke KV, disimpan HARI_SIMPAN hari. Kelola di /dashboard/cadangan.
//    Cadangan TIDAK menyertakan foto Wellness (strava/selfie) agar kecil.
//  - Foto Wellness: unduh per bulan (ZIP) dan hapus otomatis/manual di /dashboard/foto.

import { DurableObject } from "cloudflare:workers";

const DATA_PREFIX = "d:";
const LEGACY_KEY = "semua_data_scoh";
const MAKS_NILAI = 24 * 1024 * 1024; // batas satu nilai, dalam byte
const MAKS_BODY = 26 * 1024 * 1024;  // batas ukuran permintaan
const UKURAN_POTONGAN = 400000;      // karakter per baris SQLite (batas baris 2 MB)
const TANGGAL_HAPUS_FOTO = 5;        // foto bulan lalu dihapus mulai tanggal ini
const HARI_SIMPAN = 14;              // lama cadangan disimpan di KV
const TTL_CADANGAN = HARI_SIMPAN * 24 * 3600;
const POLA_TAG = /^\d{4}-\d{2}-\d{2}(-[a-z0-9]+)?$/;
const KUNCI_WELLNESS = "p3k_wellness_records";
const KUNCI_POSTER = "p3k_poster_records";
const COMPANY_SCOPED_KEYS = new Set([
  "p3k_usage_records",
  "p3k_insp_records",
  "p3k_refill_records",
  "p3k_fatigue_records",
  "sc_boxes",
]);

function normalizeCompany(v) {
  const s = String(v || "").trim().toUpperCase();
  if (!s) return null;
  if (s === "PT TBP" || s === "TBP" || s.includes("TRIMEGAH")) return "PT TBP";
  if (s === "PT GPS" || s === "GPS" || s.includes("GANE")) return "PT GPS";
  return null;
}

function rlsCanReadRow(key, row, ctx) {
  if (!ctx || ctx.role === "admin") return true;
  if (key === "p3k_fatigue_records") return false; // data medis/fatigue hanya dibaca Admin/Paramedic
  if (!COMPANY_SCOPED_KEYS.has(key) || !ctx.company) return true;
  if (!row || typeof row !== "object") return true;
  const rc = normalizeCompany(row.company);
  return !rc || rc === ctx.company;
}

function rlsSanitizeWriteRow(key, row, existing, ctx) {
  if (!ctx || ctx.role === "admin" || !row || typeof row !== "object") return { ok: true, row };
  if (COMPANY_SCOPED_KEYS.has(key) && ctx.company) {
    const rc = normalizeCompany(row.company);
    if (rc && rc !== ctx.company) {
      return { ok: false, error: "RLS: Akses tulis ditolak untuk perusahaan lain" };
    }
  }
  const clean = { ...row };
  if (key === "p3k_insp_records") {
    if (existing && existing.paramedicApproval) clean.paramedicApproval = existing.paramedicApproval;
    else delete clean.paramedicApproval;
  } else if (key === "p3k_refill_records") {
    if (existing) {
      if (existing.handedSignature) clean.handedSignature = existing.handedSignature;
      if (existing.receivedSignature) clean.receivedSignature = existing.receivedSignature;
      if (existing.approvedSignature) clean.approvedSignature = existing.approvedSignature;
    } else {
      delete clean.receivedSignature;
      delete clean.approvedSignature;
    }
  } else if (key === "p3k_fatigue_records") {
    if (existing && existing.adminCompleted) clean.adminCompleted = existing.adminCompleted;
    else delete clean.adminCompleted;
  }
  return { ok: true, row: clean };
}

const JSON_HEADERS = { "Content-Type": "application/json", "Cache-Control": "no-store" };
const json = (obj, status = 200, extra = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { ...JSON_HEADERS, ...extra } });

const HTML_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com data:",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
].join("; ");

function withSecurityHeaders(response, url, noStore = false) {
  const h = new Headers(response.headers);
  const ct = (h.get("Content-Type") || "").toLowerCase();
  h.set("X-Content-Type-Options", "nosniff");
  h.set("X-Frame-Options", "DENY");
  h.set("Referrer-Policy", "strict-origin-when-cross-origin");
  h.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  h.set("X-XSS-Protection", "0");
  h.set("Cross-Origin-Opener-Policy", "same-origin");
  h.set("Cross-Origin-Resource-Policy", "same-origin");
  if (url.protocol === "https:") {
    h.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  if (ct.includes("application/json")) {
    h.set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
  } else if (ct.includes("text/html")) {
    h.set("Content-Security-Policy", HTML_CSP);
  }
  if (noStore && !h.has("Cache-Control")) {
    h.set("Cache-Control", "no-store");
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: h,
  });
}

// Hanya kunci data ini yang boleh disinkronkan
function kunciBoleh(k) {
  if (typeof k !== "string" || !k || k.length > 100) return false;
  if (/_draft$/.test(k)) return false;
  return /^p3k_[A-Za-z0-9_]+$/.test(k) || k === "sc_boxes" || k === "sc_employee_url";
}

// Identitas record — HARUS sama dengan fungsi idOf() di klien
function h(s) {
  let x = 5381, i = s.length;
  while (i) x = ((x << 5) + x) ^ s.charCodeAt(--i);
  return (x >>> 0).toString(36) + "." + s.length.toString(36);
}
function idOf(r) {
  return r && typeof r === "object" && r.id != null ? "i:" + r.id : "h:" + h(JSON.stringify(r));
}
function parseArray(v) {
  if (v === null || v === undefined || v === "") return [];
  try {
    const a = JSON.parse(v);
    return Array.isArray(a) ? a : null;
  } catch {
    return null;
  }
}
const ukuranByte = (s) => new TextEncoder().encode(s).length;

// Tanggal (WIB) "YYYY-MM-DD", digeser selisih hari
function tanggalWIB(selisihHari) {
  return new Date(Date.now() + 7 * 3600 * 1000 + (selisihHari || 0) * 86400 * 1000).toISOString().slice(0, 10);
}

const punyaFoto = (r) => !!(r && typeof r === "object" && (r.strava || r.selfie));

// Salinan daftar tanpa foto (strava/selfie). "tanda" (opsional) dicatat di record sebagai fotoDihapus.
function tanpaFoto(arr, tanda, hanya) {
  return arr.map((r) => {
    if (!punyaFoto(r) || (hanya && !hanya(r))) return r;
    const c = { ...r };
    delete c.strava;
    delete c.selfie;
    if (tanda) c.fotoDihapus = tanda;
    return c;
  });
}

// Nama cadangan memakai waktu WIB: "2026-12-08" (harian) atau "2026-12-08-manual0930"
function tagWIB(akhiran) {
  const w = new Date(Date.now() + 7 * 3600 * 1000).toISOString();
  const hari = w.slice(0, 10);
  return akhiran ? hari + "-" + akhiran + w.slice(11, 13) + w.slice(14, 16) : hari;
}

// ───────────────────────── Durable Object: penyimpanan data ─────────────────────────
export class SyncStore extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec("CREATE TABLE IF NOT EXISTS data (k TEXT NOT NULL, i INTEGER NOT NULL, v TEXT NOT NULL, PRIMARY KEY (k, i))");
      this.sql.exec("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)");
      this.sql.exec("CREATE TABLE IF NOT EXISTS auth_attempts (ip TEXT PRIMARY KEY, fails INTEGER NOT NULL, locked_until INTEGER NOT NULL, updated_at INTEGER NOT NULL)");
      this.sql.exec("CREATE TABLE IF NOT EXISTS rls_policies (key_name TEXT PRIMARY KEY, read_scope TEXT NOT NULL, write_scope TEXT NOT NULL, delete_scope TEXT NOT NULL, approval_guard INTEGER NOT NULL)");
      const kebijakanAwal = [
        ["p3k_usage_records", "company_or_key", "company_or_key", "admin_only", 0],
        ["p3k_insp_records", "company_or_key", "company_or_key", "admin_only", 1],
        ["p3k_refill_records", "company_or_key", "company_or_key", "admin_only", 1],
        ["p3k_fatigue_records", "admin_only", "company_or_key", "admin_only", 1],
        ["sc_boxes", "company_or_key", "admin_or_key", "admin_only", 0],
        ["p3k_wellness_regs", "public_key", "public_key", "admin_only", 0],
        ["p3k_wellness_records", "public_key", "public_key", "admin_only", 0],
        ["sc_employee_url", "public_key", "admin_only", "admin_only", 0],
      ];
      for (const p of kebijakanAwal) {
        this.sql.exec(
          "INSERT OR REPLACE INTO rls_policies (key_name, read_scope, write_scope, delete_scope, approval_guard) VALUES (?, ?, ?, ?, ?)",
          p[0], p[1], p[2], p[3], p[4]
        );
      }
      this.sql.exec("CREATE TABLE IF NOT EXISTS foto (id TEXT NOT NULL, j TEXT NOT NULL, v TEXT NOT NULL, PRIMARY KEY (id, j))");
      // Arsip audit poster: tetap ada walaupun poster dihapus dari daftar
      this.sql.exec("CREATE TABLE IF NOT EXISTS arsip_poster (id TEXT PRIMARY KEY, v TEXT NOT NULL, dihapus TEXT)");
      const sudah = this.sql.exec("SELECT v FROM meta WHERE k = 'migrasi_kv'").toArray();
      if (sudah.length === 0) {
        await this.migrasiDariKV(env); // jika gagal, error dilempar dan akan dicoba lagi di permintaan berikutnya
        this.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('migrasi_kv', '1')");
      }
      // Sekali jalan: pindahkan foto yang masih menyatu di data laporan ke tabel foto
      if (this.ambilMeta("migrasi_foto") !== "1") {
        this.ctx.storage.transactionSync(() => {
          const arr = parseArray(this.baca(KUNCI_WELLNESS));
          if (arr && arr.length) this.tulisMentah(KUNCI_WELLNESS, JSON.stringify(arr.map((r) => this.pisahFoto(r))));
          this.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('migrasi_foto', '1')");
        });
      }
      if (this.ambilMeta("migrasi_poster") !== "1") {
        this.ctx.storage.transactionSync(() => {
          const v = this.baca(KUNCI_POSTER);
          if (v) this.tulisMentah(KUNCI_POSTER, this.pisahPoster(v));
          this.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('migrasi_poster', '1')");
        });
      }
    });
  }

  async migrasiDariKV(env) {
    const kv = env.DB_MONITORING;
    if (!kv) return;
    const masuk = {};
    // 1) format sangat lama (satu objek besar)
    const lamaText = await kv.get(LEGACY_KEY);
    if (lamaText) {
      try {
        const lama = JSON.parse(lamaText);
        for (const [k, v] of Object.entries(lama)) {
          if (kunciBoleh(k)) masuk[k] = typeof v === "string" ? v : JSON.stringify(v);
        }
      } catch { /* data lama rusak: abaikan */ }
    }
    // 2) format per-kunci (lebih baru, menimpa yang lama)
    let cursor;
    do {
      const daftar = await kv.list({ prefix: DATA_PREFIX, cursor });
      for (const { name } of daftar.keys) {
        const k = name.slice(DATA_PREFIX.length);
        if (!kunciBoleh(k)) continue;
        const v = await kv.get(name);
        if (v !== null) masuk[k] = v;
      }
      cursor = daftar.list_complete ? undefined : daftar.cursor;
    } while (cursor);
    for (const [k, v] of Object.entries(masuk)) this.tulis(k, v);
  }

  baca(k) {
    const baris = this.sql.exec("SELECT v FROM data WHERE k = ? ORDER BY i", k).toArray();
    return baris.length ? baris.map((b) => b.v).join("") : null;
  }

  tulisMentah(k, nilai) {
    this.sql.exec("DELETE FROM data WHERE k = ?", k);
    if (nilai.length === 0) {
      this.sql.exec("INSERT INTO data (k, i, v) VALUES (?, 0, '')", k);
      return;
    }
    for (let i = 0, n = 0; i < nilai.length; i += UKURAN_POTONGAN, n++) {
      this.sql.exec("INSERT INTO data (k, i, v) VALUES (?, ?, ?)", k, n, nilai.slice(i, i + UKURAN_POTONGAN));
    }
  }

  tulis(k, nilai) {
    this.ctx.storage.transactionSync(() => this.tulisMentah(k, nilai));
  }

  // ── Foto dipisah dari data laporan ──
  // Foto (data:...) disimpan di tabel "foto"; di record hanya tersisa alamat pendek untuk admin.
  pisahFoto(r) {
    if (!r || typeof r !== "object" || r.id == null) return r;
    let c = r;
    for (const j of ["strava", "selfie"]) {
      const v = r[j];
      if (typeof v !== "string" || !v.startsWith("data:")) continue;
      this.sql.exec("INSERT OR REPLACE INTO foto (id, j, v) VALUES (?, ?, ?)", String(r.id), j, v);
      if (c === r) c = { ...r };
      c[j] = "/dashboard/foto/lihat?id=" + encodeURIComponent(r.id) + "&j=" + j;
    }
    return c;
  }

  ambilFoto(id, j) {
    const b = this.sql.exec("SELECT v FROM foto WHERE id = ? AND j = ?", String(id), String(j)).toArray();
    return b.length ? b[0].v : "";
  }

  isiFoto(r, j) {
    const v = r[j] || "";
    return !v || v.startsWith("data:") ? v : this.ambilFoto(r.id, j);
  }

  hapusBarisFoto(id) {
    this.sql.exec("DELETE FROM foto WHERE id = ?", String(id));
  }

  // ── Poster: gambar dipisah, keterangannya diarsipkan untuk audit ──
  pisahPoster(teks) {
    const arr = parseArray(teks);
    if (!arr) return teks;
    return JSON.stringify(arr.map((r) => {
      if (!r || typeof r !== "object" || r.id == null) return r;
      let c = r;
      const m = typeof r.img === "string" && /^data:image\/(jpeg|png);base64,/.exec(r.img);
      if (m) {
        this.sql.exec("INSERT OR REPLACE INTO foto (id, j, v) VALUES (?, 'poster', ?)", "P:" + r.id, r.img);
        c = { ...r, img: "/poster?id=" + encodeURIComponent(r.id) + "&x=" + (m[1] === "png" ? "png" : "jpg") };
      }
      this.sql.exec("INSERT OR REPLACE INTO arsip_poster (id, v, dihapus) VALUES (?, ?, NULL)", String(c.id), JSON.stringify(c));
      return c;
    }));
  }

  daftarArsipPoster() {
    return this.sql.exec("SELECT v, dihapus FROM arsip_poster").toArray()
      .map((b) => ({ ...JSON.parse(b.v), dihapus: b.dihapus || "" }));
  }

  // ── Cadangan ──
  // Foto data dibaca sekaligus (tanpa await) agar konsisten, lalu disalin ke KV per kunci.
  async cadangkan(tag) {
    const kv = this.env.DB_MONITORING;
    if (!kv) throw new Error("KV untuk cadangan tidak tersedia");
    const foto = {};
    for (const r of this.sql.exec("SELECT DISTINCT k FROM data ORDER BY k").toArray()) {
      if (!kunciBoleh(r.k)) continue;
      let v = this.baca(r.k);
      if (v === null) continue;
      if (r.k === KUNCI_WELLNESS) {
        const arr = parseArray(v);
        if (arr) v = JSON.stringify(tanpaFoto(arr)); // foto tidak ikut dicadangkan
      }
      foto[r.k] = v;
    }
    const kunci = Object.keys(foto);
    for (const k of kunci) await kv.put("bak:" + tag + ":" + k, foto[k], { expirationTtl: TTL_CADANGAN });
    // _meta ditulis terakhir: cadangan baru dianggap ada bila semua datanya sudah masuk
    await kv.put("bak:" + tag + ":_meta", JSON.stringify({ waktu: new Date().toISOString(), kunci, tanpaFoto: true }), { expirationTtl: TTL_CADANGAN });
    return { sukses: true, tag, jumlah: kunci.length };
  }

  async pulihkan(tag) {
    const kv = this.env.DB_MONITORING;
    if (!kv) return { status: 500, data: { sukses: false, error: "KV untuk cadangan tidak tersedia" } };
    const metaTeks = await kv.get("bak:" + tag + ":_meta");
    if (!metaTeks) return { status: 404, data: { sukses: false, error: "Cadangan tidak ditemukan atau sudah kedaluwarsa" } };
    const { kunci } = JSON.parse(metaTeks);
    const isi = {};
    for (const k of kunci) {
      if (!kunciBoleh(k)) continue;
      const v = await kv.get("bak:" + tag + ":" + k);
      if (v === null) return { status: 409, data: { sukses: false, error: "Cadangan tidak lengkap" } };
      isi[k] = v;
    }
    // Cadangan tidak berisi foto: jangan hapus foto yang masih ada sekarang
    if (isi[KUNCI_WELLNESS] !== undefined) {
      const cadang = parseArray(isi[KUNCI_WELLNESS]);
      if (cadang) {
        const kini = new Map();
        (parseArray(this.baca(KUNCI_WELLNESS)) || []).forEach((r) => { if (r && r.id != null) kini.set(r.id, r); });
        isi[KUNCI_WELLNESS] = JSON.stringify(
          cadang.map((r) => {
            if (r && r.id != null && !punyaFoto(r) && !r.fotoDihapus) {
              const c = kini.get(r.id);
              if (punyaFoto(c)) return { ...r, strava: c.strava || "", selfie: c.selfie || "" };
            }
            return r;
          })
        );
      }
    }
    const pengaman = tagWIB("pra"); // foto kondisi saat ini, supaya pemulihan bisa dibatalkan
    await this.cadangkan(pengaman);
    this.ctx.storage.transactionSync(() => {
      for (const [k, v] of Object.entries(isi)) this.tulisMentah(k, k === KUNCI_POSTER ? this.pisahPoster(v) : v);
    });
    return { status: 200, data: { sukses: true, dipulihkan: Object.keys(isi).length, pengaman } };
  }

  async bacaSemua(ctx = { role: "admin", company: null }) {
    const hasil = {};
    for (const b of this.sql.exec("SELECT k, v FROM data ORDER BY k, i")) {
      if (!kunciBoleh(b.k)) continue;
      hasil[b.k] = (hasil[b.k] || "") + b.v;
    }
    if (!ctx || ctx.role === "admin") return hasil;
    for (const k of Object.keys(hasil)) {
      if (k === "p3k_fatigue_records") {
        hasil[k] = "[]";
        continue;
      }
      const arr = parseArray(hasil[k]);
      if (Array.isArray(arr)) {
        hasil[k] = JSON.stringify(arr.filter((row) => rlsCanReadRow(k, row, ctx)));
      }
    }
    return hasil;
  }

  // Tidak ada "await" antara baca dan tulis, jadi seluruh proses ini atomik.
  async simpan(body, ctx = { role: "admin", company: null }) {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return { status: 400, data: { sukses: false, error: "Data tidak valid" } };
    }
    const { key, value, ops } = body;
    if (typeof key !== "string" || !key) return { status: 400, data: { sukses: false, error: "Data tidak valid" } };
    // Kunci yang tidak diizinkan (draft, akun, tema, dll.) diabaikan tanpa error
    if (!kunciBoleh(key)) return { status: 200, data: { sukses: true, diabaikan: true } };
    if (ctx && ctx.role !== "admin" && key === "sc_employee_url") {
      return { status: 403, data: { sukses: false, error: "RLS: Hanya Admin yang dapat mengubah konfigurasi URL" } };
    }

    const lama = this.baca(key);
    let baru;

    if (ops && typeof ops === "object") {
      // Klien baru: terapkan selisih pada array yang tersimpan
      let arr = parseArray(lama);
      if (arr === null) arr = [];
      const peta = new Map();
      arr.forEach((r) => peta.set(idOf(r), r));
      const delList = Array.isArray(ops.del) ? ops.del : [];
      if (ctx && ctx.role !== "admin" && delList.length > 0) {
        return { status: 403, data: { sukses: false, error: "RLS: Hanya Admin yang dapat menghapus record" } };
      }
      delList.forEach((id) => {
        const r = peta.get(id);
        if (key === KUNCI_WELLNESS && r && r.id != null) this.hapusBarisFoto(r.id);
        if (key === KUNCI_POSTER && r && r.id != null) this.sql.exec("UPDATE arsip_poster SET dihapus = ? WHERE id = ?", tanggalWIB(0), String(r.id));
        peta.delete(id);
      });
      for (const r of (Array.isArray(ops.upsert) ? ops.upsert : [])) {
        const id = idOf(r);
        const cek = rlsSanitizeWriteRow(key, r, peta.get(id), ctx);
        if (!cek.ok) return { status: 403, data: { sukses: false, error: cek.error } };
        peta.set(id, cek.row);
      }
      baru = JSON.stringify(Array.from(peta.values()));
    } else if (value !== undefined) {
      const daftarBaru = parseArray(value);
      if (Array.isArray(daftarBaru) && typeof value === "string" && value.trim().startsWith("[")) {
        // Klien lama kirim array penuh: hanya tambah/ubah, tidak pernah menghapus
        const daftarLama = parseArray(lama) || [];
        const peta = new Map();
        daftarLama.forEach((r) => peta.set(idOf(r), r));
        for (const r of daftarBaru) {
          const id = idOf(r);
          const cek = rlsSanitizeWriteRow(key, r, peta.get(id), ctx);
          if (!cek.ok) return { status: 403, data: { sukses: false, error: cek.error } };
          peta.set(id, cek.row);
        }
        baru = JSON.stringify(Array.from(peta.values()));
      } else {
        baru = typeof value === "string" ? value : JSON.stringify(value); // nilai tunggal (mis. alamat)
      }
    } else {
      return { status: 400, data: { sukses: false, error: "Data tidak valid" } };
    }

    if (key === KUNCI_WELLNESS) {
      const arr = parseArray(baru);
      if (arr) baru = JSON.stringify(arr.map((r) => this.pisahFoto(r)));
    }

    if (key === KUNCI_POSTER) baru = this.pisahPoster(baru);

    if (ukuranByte(baru) > MAKS_NILAI) return { status: 413, data: { sukses: false, error: "Data terlalu besar" } };
    this.tulis(key, baru);
    return { status: 200, data: { sukses: true } };
  }

  // ── Foto Wellness ──
  ambilMeta(k) {
    const b = this.sql.exec("SELECT v FROM meta WHERE k = ?", k).toArray();
    return b.length ? b[0].v : null;
  }

  daftarWellness() {
    return parseArray(this.baca(KUNCI_WELLNESS)) || [];
  }

  ringkasanFoto(hari) {
    const potong = hari > 0 ? tanggalWIB(-hari) : null;
    const per = {};
    let total = 0, bytes = 0, akanDihapus = 0;
    for (const r of this.daftarWellness()) {
      if (!punyaFoto(r)) continue;
      const bln = String(r.date || "").slice(0, 7) || "tanpa-tanggal";
      const b = this.isiFoto(r, "strava").length + this.isiFoto(r, "selfie").length;
      per[bln] = per[bln] || { bln, jumlah: 0, bytes: 0 };
      per[bln].jumlah++;
      per[bln].bytes += b;
      total++;
      bytes += b;
      if (potong && String(r.date || "") < potong) akanDihapus++;
    }
    const bulan = Object.values(per)
      .sort((a, b) => (a.bln < b.bln ? 1 : -1))
      .map((x) => ({ bln: x.bln, jumlah: x.jumlah, mb: Math.round((x.bytes / 1048576) * 10) / 10 }));
    return {
      bulan, total, mb: Math.round((bytes / 1048576) * 10) / 10, akanDihapus,
      pengaturan: { hari: parseInt(this.ambilMeta("hapus_foto_hari") || "0", 10) || 0 },
    };
  }

  fotoBulan(bln, mulai, jumlah) {
    const daftar = this.daftarWellness()
      .filter((r) => punyaFoto(r) && (String(r.date || "").slice(0, 7) || "tanpa-tanggal") === bln)
      .sort((a, b) => (String(a.date) < String(b.date) ? -1 : 1));
    const records = daftar.slice(mulai, mulai + jumlah).map((r) => ({
      id: r.id, company: r.company, nik: r.nik, name: r.name, date: r.date,
      distanceKm: r.distanceKm, durationMin: r.durationMin, strava: this.isiFoto(r, "strava"), selfie: this.isiFoto(r, "selfie"),
    }));
    return { total: daftar.length, records };
  }

  // Hapus foto (bukan record) yang tanggalnya lebih lama dari "hari" hari. Tidak bisa dibatalkan.
  hapusFoto(hari) {
    if (!(hari >= 7)) return { sukses: false, error: "Minimal 7 hari" };
    return this.hapusFotoSebelum(tanggalWIB(-hari));
  }

  // Mulai tanggal 5 (WIB): hapus semua foto bulan sebelumnya, pemenang sudah ditetapkan.
  hapusFotoBulanLalu() {
    const hariIni = tanggalWIB(0);
    if (Number(hariIni.slice(8, 10)) < TANGGAL_HAPUS_FOTO) return { sukses: true, dihapus: 0, belumWaktunya: true };
    return this.hapusFotoSebelum(hariIni.slice(0, 7) + "-01");
  }

  hapusFotoSebelum(potong) {
    const arr = this.daftarWellness();
    let dihapus = 0;
    const baru = tanpaFoto(arr, tanggalWIB(0), (r) => { const lama = String(r.date || "") < potong; if (lama) { dihapus++; this.hapusBarisFoto(r.id); } return lama; });
    if (dihapus > 0) this.tulis(KUNCI_WELLNESS, JSON.stringify(baru));
    return { sukses: true, dihapus, sebelum: potong };
  }

  aturHapusOtomatis(hari) {
    this.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('hapus_foto_hari', ?)", String(hari));
    return { sukses: true, hari };
  }

  hapusFotoOtomatis() {
    const hari = parseInt(this.ambilMeta("hapus_foto_hari") || "0", 10) || 0;
    return hari >= 7 ? this.hapusFoto(hari) : { sukses: true, dihapus: 0, nonaktif: true };
  }

  // ── Anti-Brute-Force API Key & Basic Auth ──
  cekBlokirAuth(ip) {
    const sekarang = Date.now();
    const row = this.sql.exec("SELECT fails, locked_until, updated_at FROM auth_attempts WHERE ip = ?", ip).toArray()[0];
    if (!row) return { blocked: false, retryAfter: 0 };
    if (row.locked_until > sekarang) {
      return { blocked: true, retryAfter: Math.max(1, Math.ceil((row.locked_until - sekarang) / 1000)) };
    }
    if (sekarang - row.updated_at > 600000) {
      this.sql.exec("DELETE FROM auth_attempts WHERE ip = ?", ip);
    }
    return { blocked: false, retryAfter: 0 };
  }

  catatGagalAuth(ip) {
    const sekarang = Date.now();
    const row = this.sql.exec("SELECT fails, updated_at FROM auth_attempts WHERE ip = ?", ip).toArray()[0];
    const fails = (!row || sekarang - row.updated_at > 600000) ? 1 : row.fails + 1;
    const lockedUntil = fails >= 15 ? sekarang + 300000 : 0; // kunci 5 menit setelah 15x gagal
    this.sql.exec(
      "INSERT OR REPLACE INTO auth_attempts (ip, fails, locked_until, updated_at) VALUES (?, ?, ?, ?)",
      ip, fails, lockedUntil, sekarang
    );
    return { fails, lockedUntil };
  }

  hapusGagalAuth(ip) {
    this.sql.exec("DELETE FROM auth_attempts WHERE ip = ?", ip);
  }
}

// ───────────────────────── Keamanan ─────────────────────────

// Bandingkan teks tanpa bocor waktu (untuk Basic Auth)
async function samaAman(a, b) {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(String(a))),
    crypto.subtle.digest("SHA-256", enc.encode(String(b))),
  ]);
  const x = new Uint8Array(ha), y = new Uint8Array(hb);
  let beda = 0;
  for (let i = 0; i < x.length; i++) beda |= x[i] ^ y[i];
  return beda === 0;
}

async function cekLoginAdmin(request, env) {
  if (!env.ADMIN_USER || !env.ADMIN_PASS) return false;
  const header = request.headers.get("Authorization") || "";
  const [scheme, encoded] = header.split(" ");
  if (scheme !== "Basic" || !encoded) return false;
  let teks;
  try {
    teks = atob(encoded);
  } catch {
    return false;
  }
  const i = teks.indexOf(":"); // sandi boleh mengandung ":"
  if (i < 0) return false;
  const okUser = await samaAman(teks.slice(0, i), env.ADMIN_USER);
  const okPass = await samaAman(teks.slice(i + 1), env.ADMIN_PASS);
  return okUser && okPass;
}

// Permintaan dianggap berasal dari situs sendiri bila browser menandainya same-origin
// (Sec-Fetch-Site), atau Origin/Referer cocok. curl/skrip luar biasanya tidak lolos.
function dariSitusSendiri(request, url) {
  const site = request.headers.get("Sec-Fetch-Site");
  if (site) return site === "same-origin";
  const origin = request.headers.get("Origin");
  if (origin) return origin === url.origin;
  const ref = request.headers.get("Referer");
  if (ref) {
    try {
      return new URL(ref).origin === url.origin;
    } catch {
      return false;
    }
  }
  return false;
}

// Akses ke API: (a) kode akses karyawan yang cocok dengan secret EMPLOYEE_KEY (atau EMPLOYEE_KEY_PREVIOUS saat rotasi),
// atau (b) admin yang login Basic Auth DAN permintaan berasal dari situs sendiri (mencegah CSRF).
// Permintaan browser cross-site selalu ditolak. Bila EMPLOYEE_KEY belum diset, jalur (a) tertutup.
async function resolveRlsContext(request, env, url) {
  const site = request.headers.get("Sec-Fetch-Site");
  if (site === "cross-site") return null;

  if (dariSitusSendiri(request, url) && (await cekLoginAdmin(request, env))) {
    return { role: "admin", company: "ALL", keyStatus: "admin" };
  }

  const kodeRaw = request.headers.get("X-SC-Key");
  const kode = typeof kodeRaw === "string" ? kodeRaw.trim() : "";
  if (kode && env.EMPLOYEE_KEY && (await samaAman(kode, String(env.EMPLOYEE_KEY).trim()))) {
    return { role: "employee", company: normalizeCompany(request.headers.get("X-SC-Company")), keyStatus: "active" };
  }
  if (kode && env.EMPLOYEE_KEY_PREVIOUS && (await samaAman(kode, String(env.EMPLOYEE_KEY_PREVIOUS).trim()))) {
    return { role: "employee", company: normalizeCompany(request.headers.get("X-SC-Company")), keyStatus: "rotating" };
  }
  return null;
}

async function cekAkses(request, env, url) {
  return (await resolveRlsContext(request, env, url)) !== null;
}

// Pembatas laju (binding "ratelimits" di wrangler.jsonc). Bila binding belum ada, dilewati.
async function bolehLewat(env, namaBinding, request) {
  const rl = env[namaBinding];
  if (!rl) return true;
  try {
    const ip = request.headers.get("CF-Connecting-IP") || "anonim";
    const { success } = await rl.limit({ key: ip });
    return success;
  } catch {
    return true; // jangan blokir pengguna bila pembatas bermasalah
  }
}

const tolakLaju = () => json({ sukses: false, error: "Terlalu banyak permintaan, coba lagi sebentar" }, 429, { "Retry-After": "30" });


// ───────────────────────── Halaman admin cadangan ─────────────────────────
const HALAMAN_CADANGAN = `<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Cadangan Data | Safe Core</title>
<style>
body{font-family:system-ui,sans-serif;background:#071a45;color:#fff;margin:0;padding:18px}
.k{max-width:640px;margin:0 auto}
h1{font-size:20px}
p{font-size:14px;opacity:.85;line-height:1.5}
.b{display:flex;gap:8px;align-items:center;justify-content:space-between;background:#0b2a6b;border:1px solid #2f6bff;border-radius:12px;padding:10px 12px;margin:8px 0;flex-wrap:wrap}
button,a.t{padding:9px 12px;border-radius:10px;border:0;background:#2f6bff;color:#fff;font-weight:700;font-size:14px;text-decoration:none;cursor:pointer}
button.m{background:#b3261e}
#pesan{min-height:20px;color:#ffd27a;font-size:14px;margin:8px 0}
</style></head><body><div class="k">
<h1>Cadangan Data Safe Core</h1>
<p>Cadangan otomatis dibuat setiap hari sekitar pukul 03.00 WIB dan disimpan ${HARI_SIMPAN} hari. Unduh untuk menyimpan salinan sendiri, atau Pulihkan untuk mengembalikan data ke tanggal tertentu.</p>
<button id="buat">Buat cadangan sekarang</button><div id="pesan"></div><div id="daftar">Memuat...</div>
<p><a href="/dashboard" style="color:#8fd3ff">Kembali ke dashboard</a> | <a href="/dashboard/foto" style="color:#8fd3ff">Foto Wellness</a></p>
</div><script>
var d=document.getElementById('daftar'),p=document.getElementById('pesan');
function esc(s){return String(s).replace(/[&<>"']/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}
function muat(){fetch('/dashboard/cadangan/daftar',{cache:'no-store'}).then(function(r){return r.json()}).then(function(a){
 if(!a.length){d.textContent='Belum ada cadangan.';return}
 d.innerHTML=a.map(function(x){var w=x.waktu?new Date(x.waktu).toLocaleString('id-ID',{timeZone:'Asia/Jakarta'}):'';
  return '<div class="b"><div><b>'+esc(x.tag)+'</b><br><small>'+esc(w)+' | '+x.jumlah+' data</small></div><div><a class="t" href="/dashboard/cadangan/unduh?tgl='+encodeURIComponent(x.tag)+'">Unduh</a> <button class="m" data-t="'+esc(x.tag)+'">Pulihkan</button></div></div>'}).join('')
 }).catch(function(){d.textContent='Gagal memuat daftar.'})}
d.onclick=function(e){var t=e.target.getAttribute&&e.target.getAttribute('data-t');if(!t)return;
 if(!confirm('Pulihkan data dari cadangan '+t+'? Data yang ada di cadangan akan menimpa data saat ini. Cadangan pengaman dibuat otomatis lebih dulu.'))return;
 p.textContent='Memulihkan...';
 fetch('/dashboard/cadangan/pulihkan?tgl='+encodeURIComponent(t),{method:'POST'}).then(function(r){return r.json()}).then(function(j){p.textContent=j.sukses?'Selesai: '+j.dipulihkan+' data dipulihkan. Cadangan pengaman: '+j.pengaman:'Gagal: '+(j.error||'');muat()}).catch(function(){p.textContent='Gagal memulihkan.'})};
document.getElementById('buat').onclick=function(){p.textContent='Membuat cadangan...';fetch('/dashboard/cadangan/buat',{method:'POST'}).then(function(r){return r.json()}).then(function(j){p.textContent=j.sukses?'Cadangan dibuat: '+j.tag:'Gagal: '+(j.error||'');muat()}).catch(function(){p.textContent='Gagal.'})};
muat();
</script></body></html>`;

// Rute admin cadangan (sudah lolos Basic Auth karena berada di bawah /dashboard)
async function rutCadangan(request, env, url, path) {
  const kv = env.DB_MONITORING;
  const stub = env.SYNC_STORE.get(env.SYNC_STORE.idFromName("utama"));
  const bagian = path.replace(/\/+$/, "");

  if (request.method === "GET" && bagian === "/dashboard/cadangan") {
    return new Response(HALAMAN_CADANGAN, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
  }

  if (request.method === "GET" && bagian === "/dashboard/cadangan/daftar") {
    const hasil = [];
    let cursor;
    do {
      const l = await kv.list({ prefix: "bak:", cursor });
      for (const { name } of l.keys) {
        if (!name.endsWith(":_meta")) continue;
        const tag = name.slice(4, -6);
        if (!POLA_TAG.test(tag)) continue;
        let meta = {};
        try { meta = JSON.parse((await kv.get(name)) || "{}"); } catch { /* abaikan */ }
        hasil.push({ tag, waktu: meta.waktu || null, jumlah: Array.isArray(meta.kunci) ? meta.kunci.length : 0 });
      }
      cursor = l.list_complete ? undefined : l.cursor;
    } while (cursor);
    hasil.sort((a, b) => String(b.waktu || b.tag).localeCompare(String(a.waktu || a.tag)));
    return json(hasil);
  }

  if (request.method === "GET" && bagian === "/dashboard/cadangan/unduh") {
    const tag = url.searchParams.get("tgl") || "";
    if (!POLA_TAG.test(tag)) return json({ sukses: false, error: "Tanggal tidak valid" }, 400);
    const metaTeks = await kv.get("bak:" + tag + ":_meta");
    if (!metaTeks) return json({ sukses: false, error: "Cadangan tidak ditemukan" }, 404);
    const meta = JSON.parse(metaTeks);
    const data = {};
    for (const k of meta.kunci) {
      if (!kunciBoleh(k)) continue;
      const v = await kv.get("bak:" + tag + ":" + k);
      if (v !== null) data[k] = v;
    }
    return new Response(JSON.stringify({ tag, waktu: meta.waktu, data }), {
      headers: { ...JSON_HEADERS, "Content-Disposition": 'attachment; filename="safecore-' + tag + '.json"' },
    });
  }

  if (request.method === "POST" && (bagian === "/dashboard/cadangan/buat" || bagian === "/dashboard/cadangan/pulihkan")) {
    if (!dariSitusSendiri(request, url)) return json({ sukses: false, error: "Hanya dari halaman dashboard" }, 403);
    if (bagian === "/dashboard/cadangan/buat") return json(await stub.cadangkan(tagWIB("manual")));
    const tag = url.searchParams.get("tgl") || "";
    if (!POLA_TAG.test(tag)) return json({ sukses: false, error: "Tanggal tidak valid" }, 400);
    const hasil = await stub.pulihkan(tag);
    return json(hasil.data, hasil.status);
  }

  return new Response("Not found", { status: 404 });
}

// ───────────────────────── Halaman admin foto Wellness ─────────────────────────
const HALAMAN_FOTO = `<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Foto Wellness | Safe Core</title>
<style>
body{font-family:system-ui,sans-serif;background:#071a45;color:#fff;margin:0;padding:18px}
.k{max-width:640px;margin:0 auto}
h1{font-size:20px}h2{font-size:16px;margin:22px 0 6px}
p,label{font-size:14px;opacity:.9;line-height:1.5}
.b{display:flex;gap:8px;align-items:center;justify-content:space-between;background:#0b2a6b;border:1px solid #2f6bff;border-radius:12px;padding:10px 12px;margin:8px 0;flex-wrap:wrap}
button{padding:9px 12px;border-radius:10px;border:0;background:#2f6bff;color:#fff;font-weight:700;font-size:14px;cursor:pointer}
button:disabled{opacity:.5}button.m{background:#b3261e}
input[type=number]{width:80px;padding:8px;border-radius:8px;border:1px solid #6ecdff;font-size:15px}
#pesan{min-height:20px;color:#ffd27a;font-size:14px;margin:8px 0}
a{color:#8fd3ff}
</style></head><body><div class="k">
<h1>Foto Wellness (Strava dan selfie)</h1>
<p><b>Otomatis:</b> mulai tanggal 5 pukul 03.00 WIB, semua foto bulan sebelumnya dihapus. Unduh ZIP paling lambat tanggal 4.</p>
<p>Unduh foto per bulan sebagai file ZIP sebelum foto dihapus. Yang dihapus hanya foto; data peserta, jarak, dan durasi tetap ada. Penghapusan tidak bisa dibatalkan dan foto tidak ikut dalam cadangan.</p>
<div id="pesan"></div>
<h2>Foto per bulan</h2><div id="daftar">Memuat...</div>
<h2>Poster Health Info (data audit)</h2>
<div class="b"><div><label>Tahun <input type="number" id="thn" min="2020" max="2100"></label><br><small>Berisi gambar poster dan daftar.csv (tanggal unggah, judul, tanggal dibagikan, narasi). Termasuk poster yang sudah dihapus.</small></div><button id="arsip">Unduh ZIP Poster</button></div>
<h2>Hapus foto lama</h2>
<div class="b"><div><label>Foto yang lebih lama dari <input type="number" id="hari" min="7" max="3650" value="60"> hari</label><br><label><input type="checkbox" id="oto"> Hapus otomatis setiap hari (pukul 03.00 WIB)</label></div>
<div><button id="simpan">Simpan</button></div></div>
<div class="b"><div id="info">...</div><div><button class="m" id="hapus">Hapus sekarang</button></div></div>
<p><a href="/dashboard">Kembali ke dashboard</a> | <a href="/dashboard/cadangan">Cadangan data</a></p>
</div><script>
var T=(function(){var t=[],c,n,k;for(n=0;n<256;n++){c=n;for(k=0;k<8;k++)c=c&1?0xEDB88320^(c>>>1):c>>>1;t[n]=c>>>0}return t})();
function crc(u){var c=0xFFFFFFFF;for(var i=0;i<u.length;i++)c=T[(c^u[i])&255]^(c>>>8);return(c^0xFFFFFFFF)>>>0}
function u16(v){return[v&255,(v>>>8)&255]}
function u32(v){return[v&255,(v>>>8)&255,(v>>>16)&255,(v>>>24)&255]}
function buatZip(files){var parts=[],cen=[],off=0,enc=new TextEncoder();
 files.forEach(function(f){var nm=enc.encode(f.name),cr=crc(f.data),sz=f.data.length;
  var lh=new Uint8Array([].concat([0x50,0x4b,3,4],u16(20),u16(0x0800),u16(0),u16(0),u16(0x21),u32(cr),u32(sz),u32(sz),u16(nm.length),u16(0)));
  parts.push(lh,nm,f.data);cen.push({nm:nm,cr:cr,sz:sz,off:off});off+=lh.length+nm.length+sz});
 var cs=off,csz=0;
 cen.forEach(function(e){var ch=new Uint8Array([].concat([0x50,0x4b,1,2],u16(20),u16(20),u16(0x0800),u16(0),u16(0),u16(0x21),u32(e.cr),u32(e.sz),u32(e.sz),u16(e.nm.length),u16(0),u16(0),u16(0),u16(0),u32(0),u32(e.off)));parts.push(ch,e.nm);csz+=ch.length+e.nm.length});
 parts.push(new Uint8Array([].concat([0x50,0x4b,5,6],u16(0),u16(0),u16(cen.length),u16(cen.length),u32(csz),u32(cs),u16(0))));
 return new Blob(parts,{type:'application/zip'})}
function bytes(d){var i=d.indexOf(',');var b=atob(d.slice(i+1)),u=new Uint8Array(b.length);for(var j=0;j<b.length;j++)u[j]=b.charCodeAt(j);return u}
function ext(d){return d.indexOf('data:image/png')===0?'png':'jpg'}
function bersih(s){return String(s||'').replace(/[^A-Za-z0-9._-]+/g,'_').slice(0,40)}
function csv(v){return '"'+String(v==null?'':v).replace(/"/g,'""')+'"'}
var p=document.getElementById('pesan'),d=document.getElementById('daftar');
function esc(s){return String(s).replace(/[&<>"']/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}
function hari(){return parseInt(document.getElementById('hari').value,10)||0}
function muat(){fetch('/dashboard/foto/ringkasan?hari='+hari(),{cache:'no-store'}).then(function(r){return r.json()}).then(function(j){
 if(j.pengaturan&&j.pengaturan.hari>0&&!muat.sudah){document.getElementById('hari').value=j.pengaturan.hari}
 document.getElementById('oto').checked=!!(j.pengaturan&&j.pengaturan.hari>0);muat.sudah=1;
 document.getElementById('info').textContent='Total '+j.total+' record berfoto (sekitar '+j.mb+' MB). Akan dihapus sekarang: '+j.akanDihapus+' record.';
 d.innerHTML=j.bulan.length?j.bulan.map(function(x){return '<div class="b"><div><b>'+esc(x.bln)+'</b><br><small>'+x.jumlah+' record | sekitar '+x.mb+' MB</small></div><button data-b="'+esc(x.bln)+'" data-n="'+x.jumlah+'">Unduh ZIP</button></div>'}).join(''):'Tidak ada foto tersimpan.'
 }).catch(function(){d.textContent='Gagal memuat.'})}
d.onclick=function(e){var b=e.target.getAttribute&&e.target.getAttribute('data-b');if(!b)return;var btn=e.target;btn.disabled=true;unduh(b,parseInt(btn.getAttribute('data-n'),10)).then(function(){btn.disabled=false}).catch(function(x){btn.disabled=false;p.textContent='Gagal: '+x.message})};
async function unduh(bln,total){var files=[],baris=['perusahaan,nik,nama,tanggal,jarak_km,durasi_menit,file_strava,file_selfie'],mulai=0,N=25;
 while(mulai<total){p.textContent='Mengambil foto '+Math.min(mulai+N,total)+' dari '+total+'...';
  var r=await fetch('/dashboard/foto/data?bln='+encodeURIComponent(bln)+'&mulai='+mulai+'&jumlah='+N,{cache:'no-store'});if(!r.ok)throw new Error('server '+r.status);
  var j=await r.json();if(!j.records.length)break;
  j.records.forEach(function(x){var base=bersih(x.company)+'_'+bersih(x.nik)+'_'+bersih(x.name)+'_'+bersih(x.date),fs='',fe='';
   if(x.strava){fs=bln+'/'+base+'_strava.'+ext(x.strava);files.push({name:fs,data:bytes(x.strava)})}
   if(x.selfie){fe=bln+'/'+base+'_selfie.'+ext(x.selfie);files.push({name:fe,data:bytes(x.selfie)})}
   baris.push([x.company,x.nik,x.name,x.date,x.distanceKm,x.durationMin,fs,fe].map(csv).join(','))});
  mulai+=j.records.length}
 files.push({name:bln+'/daftar.csv',data:new TextEncoder().encode('\\uFEFF'+baris.join('\\r\\n'))});
 var a=document.createElement('a');a.href=URL.createObjectURL(buatZip(files));a.download='foto-wellness-'+bln+'.zip';document.body.appendChild(a);a.click();
 setTimeout(function(){URL.revokeObjectURL(a.href);a.remove()},4000);p.textContent='ZIP siap: '+files.length+' file. Cek folder Unduhan.'}
document.getElementById('thn').value=new Date().getFullYear();
document.getElementById('arsip').onclick=function(){var b=this;b.disabled=true;unduhPoster(document.getElementById('thn').value).catch(function(x){p.textContent='Gagal: '+x.message}).then(function(){b.disabled=false})};
async function unduhPoster(thn){
 var r=await fetch('/dashboard/foto/poster',{cache:'no-store'});if(!r.ok)throw new Error('server '+r.status);
 function wib(t){return t?new Date(Date.parse(t)+25200000).toISOString().slice(0,10):''}
 var semua=(await r.json()).filter(function(x){return wib(x.createdAt).slice(0,4)===thn||(x.sharedLog||[]).some(function(d){return d.slice(0,4)===thn})}).sort(function(a,b){return String(a.createdAt)<String(b.createdAt)?-1:1});
 if(!semua.length){p.textContent='Tidak ada poster pada tahun '+thn+'.';return}
 var files=[],baris=['no,tanggal_unggah,judul,tanggal_dibagikan,jumlah_dibagikan,dihapus_tanggal,file,narasi'],gagal=0;
 for(var i=0;i<semua.length;i++){var x=semua[i],nama='';p.textContent='Mengambil poster '+(i+1)+' dari '+semua.length+'...';
  var g=x.img?await fetch(x.img):null;
  if(g&&g.ok){nama=('00'+(i+1)).slice(-3)+'_'+wib(x.createdAt)+'_'+bersih(x.judul||'poster')+(g.headers.get('Content-Type')==='image/png'?'.png':'.jpg');files.push({name:'poster-'+thn+'/'+nama,data:new Uint8Array(await g.arrayBuffer())})}else gagal++;
  var log=(x.sharedLog||[]).slice().sort();
  baris.push([i+1,wib(x.createdAt),x.judul,log.join(' | '),log.length,x.dihapus,nama,x.narasi].map(function(v){v=String(v==null?'':v);if(/^[=+\\-@]/.test(v))v="'"+v;return csv(v)}).join(','))}
 files.push({name:'poster-'+thn+'/daftar.csv',data:new TextEncoder().encode('\\uFEFF'+baris.join('\\r\\n'))});
 var a=document.createElement('a');a.href=URL.createObjectURL(buatZip(files));a.download='arsip-poster-'+thn+'.zip';document.body.appendChild(a);a.click();
 setTimeout(function(){URL.revokeObjectURL(a.href);a.remove()},4000);p.textContent='ZIP siap: '+semua.length+' poster.'+(gagal?' '+gagal+' gambar tidak ditemukan.':'')}
document.getElementById('hari').onchange=muat;
document.getElementById('simpan').onclick=function(){var h=document.getElementById('oto').checked?hari():0;if(h&&h<7){p.textContent='Minimal 7 hari.';return}
 fetch('/dashboard/foto/pengaturan?hari='+h,{method:'POST'}).then(function(r){return r.json()}).then(function(j){p.textContent=j.sukses?(h?'Tersimpan: foto lebih dari '+h+' hari dihapus otomatis.':'Hapus otomatis dimatikan.'):'Gagal: '+(j.error||'');muat()})};
document.getElementById('hapus').onclick=function(){var h=hari();if(h<7){p.textContent='Minimal 7 hari.';return}
 if(!confirm('Hapus foto yang lebih lama dari '+h+' hari? Pastikan sudah diunduh. Ini tidak bisa dibatalkan.'))return;
 fetch('/dashboard/foto/hapus?hari='+h,{method:'POST'}).then(function(r){return r.json()}).then(function(j){p.textContent=j.sukses?'Selesai: foto '+j.dihapus+' record dihapus.':'Gagal: '+(j.error||'');muat()})};
muat();
</script></body></html>`;

function kirimGambar(v) {
  const m = /^data:(image\/(?:jpeg|png));base64,(.+)$/.exec(v || "");
  if (!m) return new Response("Not found", { status: 404 });
  const bytes = Uint8Array.from(atob(m[2]), (c) => c.charCodeAt(0));
  return new Response(bytes, { headers: { "Content-Type": m[1], "Cache-Control": "public, max-age=86400" } });
}

// Rute admin foto Wellness (di bawah /dashboard, sudah lolos Basic Auth)
async function rutFoto(request, env, url, path) {
  const stub = env.SYNC_STORE.get(env.SYNC_STORE.idFromName("utama"));
  const bagian = path.replace(/\/+$/, "");
  const angka = (nama, awal) => { const n = parseInt(url.searchParams.get(nama) || "", 10); return Number.isFinite(n) ? n : awal; };

  if (request.method === "GET" && bagian === "/dashboard/foto") {
    return new Response(HALAMAN_FOTO, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
  }
  if (request.method === "GET" && bagian === "/dashboard/foto/lihat") {
    const j = url.searchParams.get("j");
    const v = j === "strava" || j === "selfie" ? await stub.ambilFoto(url.searchParams.get("id") || "", j) : "";
    const m = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(v);
    if (!m) return new Response("Not found", { status: 404 });
    const bytes = Uint8Array.from(atob(m[2]), (c) => c.charCodeAt(0));
    return new Response(bytes, { headers: { "Content-Type": m[1], "Cache-Control": "private, max-age=3600" } });
  }
  if (request.method === "GET" && bagian === "/dashboard/foto/poster") {
    return json(await stub.daftarArsipPoster());
  }
  if (request.method === "GET" && bagian === "/dashboard/foto/ringkasan") {
    return json(await stub.ringkasanFoto(Math.max(0, angka("hari", 0))));
  }
  if (request.method === "GET" && bagian === "/dashboard/foto/data") {
    const bln = url.searchParams.get("bln") || "";
    if (!/^(\d{4}-\d{2}|tanpa-tanggal)$/.test(bln)) return json({ sukses: false, error: "Bulan tidak valid" }, 400);
    return json(await stub.fotoBulan(bln, Math.max(0, angka("mulai", 0)), Math.min(50, Math.max(1, angka("jumlah", 25)))));
  }
  if (request.method === "POST" && (bagian === "/dashboard/foto/pengaturan" || bagian === "/dashboard/foto/hapus")) {
    if (!dariSitusSendiri(request, url)) return json({ sukses: false, error: "Hanya dari halaman dashboard" }, 403);
    const hari = angka("hari", -1);
    if (bagian === "/dashboard/foto/pengaturan") {
      if (!(hari === 0 || (hari >= 7 && hari <= 3650))) return json({ sukses: false, error: "Hari tidak valid" }, 400);
      return json(await stub.aturHapusOtomatis(hari));
    }
    if (!(hari >= 7 && hari <= 3650)) return json({ sukses: false, error: "Minimal 7 hari" }, 400);
    return json(await stub.hapusFoto(hari));
  }
  return new Response("Not found", { status: 404 });
}

// ───────────────────────── Router ─────────────────────────
export default {
  // Cadangan harian (Cron Trigger di wrangler.jsonc)
  async scheduled(event, env, ctx) {
    const stub = env.SYNC_STORE.get(env.SYNC_STORE.idFromName("utama"));
    ctx.waitUntil(
      (async () => {
        try { await stub.hapusFotoBulanLalu(); await stub.hapusFotoOtomatis(); } catch (e) { console.error("Hapus foto gagal:", e && e.message); }
        try { await stub.cadangkan(tagWIB()); } catch (e) { console.error("Cadangan gagal:", e && e.message); }
      })()
    );
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.toLowerCase();
    const isSensitive = path.startsWith("/dashboard") || path.startsWith("/api/");
    const res = await handleFetch(request, env, url, path);
    return withSecurityHeaders(res, url, isSensitive);
  },
};

async function handleFetch(request, env, url, path) {
    // 1. Seluruh jalur /dashboard* dikunci (Basic Auth)
    if (path.startsWith("/dashboard")) {
      if (!(await cekLoginAdmin(request, env))) {
        return new Response("Akses Ditolak: Halaman ini khusus pemilik.", {
          status: 401,
          headers: { "WWW-Authenticate": 'Basic realm="Area Khusus Pemilik"' },
        });
      }
      if (path === "/dashboard/foto" || path.startsWith("/dashboard/foto/")) {
        try {
          return await rutFoto(request, env, url, path);
        } catch (err) {
          console.error("rutFoto error:", err);
          return json({ sukses: false, error: "Terjadi kesalahan server" }, 500);
        }
      }
      if (path === "/dashboard/cadangan" || path.startsWith("/dashboard/cadangan/")) {
        try {
          return await rutCadangan(request, env, url, path);
        } catch (err) {
          console.error("rutCadangan error:", err);
          return json({ sukses: false, error: "Terjadi kesalahan server" }, 500);
        }
      }
      return env.ASSETS.fetch(request);
    }

    // 2. Jalur sinkron data
    if (path === "/api/sync-all") {
      try {
        if (request.method === "OPTIONS") {
          return new Response("CORS tidak diizinkan", { status: 403 });
        }
        if (request.method !== "GET" && request.method !== "POST") {
          return new Response("Method tidak diizinkan", { status: 405, headers: { Allow: "GET, POST" } });
        }
        // Tolak API key yang dikirim lewat URL query string agar tidak bocor di log/history/Referer
        for (const p of ["key", "api_key", "apikey", "token", "access_key"]) {
          if (url.searchParams.has(p)) {
            return json({ sukses: false, error: "API key wajib dikirim lewat header X-SC-Key, bukan URL" }, 400);
          }
        }

        const stub = env.SYNC_STORE.get(env.SYNC_STORE.idFromName("utama"));
        const clientIp = request.headers.get("CF-Connecting-IP") || "anonim";
        const blokir = await stub.cekBlokirAuth(clientIp);
        if (blokir.blocked) {
          return json({ sukses: false, error: "Terlalu banyak percobaan gagal, coba lagi nanti" }, 429, { "Retry-After": String(blokir.retryAfter) });
        }

        const rlsCtx = await resolveRlsContext(request, env, url);
        if (!rlsCtx) {
          // Batasi tebak-tebakan kode: Cloudflare Rate Limiting + penguncian IP di Durable Object
          await stub.catatGagalAuth(clientIp);
          if (!(await bolehLewat(env, "RL_GAGAL", request))) return tolakLaju();
          return json({ sukses: false, error: "Kode akses diperlukan" }, 403);
        }
        await stub.hapusGagalAuth(clientIp);

        const rlsHeaders = {
          "X-SC-RLS-Policy": "enforced",
          "X-SC-RLS-Role": rlsCtx.role,
          "X-SC-RLS-Company": rlsCtx.company || "UNSCOPED",
          "Cache-Control": "no-store, private",
          "Pragma": "no-cache",
          "Vary": "X-SC-Key, Authorization, Origin",
        };
        if (rlsCtx.keyStatus === "rotating") {
          rlsHeaders["X-SC-Key-Rotation"] = "deprecated";
        }

        if (request.method === "GET") {
          if (!(await bolehLewat(env, "RL_BACA", request))) return tolakLaju();
          return json(await stub.bacaSemua(rlsCtx), 200, rlsHeaders);
        }

        if (!(await bolehLewat(env, "RL_TULIS", request))) return tolakLaju();
        const panjang = parseInt(request.headers.get("Content-Length") || "0", 10);
        if (panjang > MAKS_BODY) return json({ sukses: false, error: "Data terlalu besar" }, 413);
        let body;
        try {
          body = await request.json();
        } catch {
          return json({ sukses: false, error: "JSON tidak valid" }, 400);
        }
        const hasil = await stub.simpan(body, rlsCtx);
        return json(hasil.data, hasil.status, rlsHeaders);
      } catch (err) {
        console.error("/api/sync-all error:", err);
        return json({ sukses: false, error: "Terjadi kesalahan server" }, 500);
      }
    }

    // Gambar poster: memang untuk dibagikan ke karyawan, jadi tanpa login
    if (path === "/poster" && request.method === "GET") {
      const stub = env.SYNC_STORE.get(env.SYNC_STORE.idFromName("utama"));
      return kirimGambar(await stub.ambilFoto("P:" + (url.searchParams.get("id") || ""), "poster"));
    }

    // 3. Berkas internal tidak boleh dibuka publik
    if (/^\/(worker\.js|wrangler\.jsonc?|package(-lock)?\.json|\.assetsignore|\.git|\.dev\.vars|\.env(\..*)?|node_modules)/.test(path)) {
      return new Response("Not found", { status: 404 });
    }

    // 4. Halaman lain (index.html) bebas dibuka karyawan
    return env.ASSETS.fetch(request);
}
