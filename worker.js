export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // 1. Kunci akses ke halaman dashboard.html & API pembaca data
    if (
      url.pathname === "/dashboard" ||
      url.pathname === "/dashboard.html" ||
      url.pathname === "/api/data"
    ) {
      const authHeader = request.headers.get("Authorization");
      let isAuthorized = false;

      if (authHeader) {
        const [scheme, encoded] = authHeader.split(" ");
        if (scheme === "Basic") {
          const decoded = atob(encoded);
          const [user, pass] = decoded.split(":");
          if (user === env.ADMIN_USER && pass === env.ADMIN_PASS) {
            isAuthorized = true;
          }
        }
      }

      if (!isAuthorized) {
        return new Response("Akses Ditolak: Halaman ini khusus pemilik.", {
          status: 401,
          headers: {
            "WWW-Authenticate": 'Basic realm="Area Khusus Pemilik"',
          },
        });
      }

      // Jalur untuk dashboard membaca semua data yang tersimpan
      if (url.pathname === "/api/data") {
        const dataTersimpan = await env.DB_MONITORING.get("semua_laporan");
        return new Response(dataTersimpan || "[]", {
          headers: { "Content-Type": "application/json" },
        });
      }

      return env.ASSETS.fetch(request);
    }

    // 2. Jalur otomatis menerima data dari halaman index.html karyawan
    if (url.pathname === "/api/kirim" && request.method === "POST") {
      try {
        const dataBaru = await request.json();
        dataBaru.waktu_terima = new Date().toISOString();

        // Ambil data lama dari KV DB_MONITORING
        const dataLamaText = await env.DB_MONITORING.get("semua_laporan");
        const daftarData = dataLamaText ? JSON.parse(dataLamaText) : [];

        // Masukkan laporan terbaru di urutan atas
        daftarData.unshift(dataBaru);

        // Simpan kembali ke Cloudflare KV
        await env.DB_MONITORING.put("semua_laporan", JSON.stringify(daftarData));

        return new Response(JSON.stringify({ sukses: true }), {
          headers: { "Content-Type": "application/json" },
        });
      } catch (err) {
        return new Response(
          JSON.stringify({ sukses: false, error: err.message }),
          {
            status: 500,
            headers: { "Content-Type": "application/json" },
          }
        );
      }
    }

    // 3. Halaman index.html bebas dibuka oleh karyawan
    return env.ASSETS.fetch(request);
  },
};
