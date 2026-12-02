export async function onRequest(context) {
  const USER_VALID = context.env.ADMIN_USER;
  const PASS_VALID = context.env.ADMIN_PASS;

  const authHeader = context.request.headers.get("Authorization");

  if (authHeader) {
    const [scheme, encoded] = authHeader.split(" ");
    if (scheme === "Basic") {
      const decoded = atob(encoded);
      const [user, pass] = decoded.split(":");

      if (user === USER_VALID && pass === PASS_VALID) {
        return context.next();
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

