export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Kunci akses ke file dashboard.html
    if (url.pathname === "/dashboard" || url.pathname === "/dashboard.html") {
      const authHeader = request.headers.get("Authorization");

      if (authHeader) {
        const [scheme, encoded] = authHeader.split(" ");
        if (scheme === "Basic") {
          const decoded = atob(encoded);
          const [user, pass] = decoded.split(":");

          if (user === env.ADMIN_USER && pass === env.ADMIN_PASS) {
            return env.ASSETS.fetch(request);
          }
        }
      }

      return new Response("Akses Ditolak: Halaman ini khusus pemilik.", {
        status: 401,
        headers: {
          "WWW-Authenticate": 'Basic realm="Area Khusus Pemilik"',
        },
      });
    }

    // Halaman index.html bebas dibuka karyawan
    return env.ASSETS.fetch(request);
  },
};
