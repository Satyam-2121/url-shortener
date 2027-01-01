import express, { type ErrorRequestHandler } from "express";
import { pool } from "./db/postgres";
import { redisClient, connectRedis } from "./db/redis";
import { createShortUrl } from "./services/url.service";

const app = express();
const port = Number(process.env.PORT ?? 3000);
const redirectCacheTtlSeconds = 5 * 60;
const cacheWaitMs = 300;

// A ready socket can still stall. Bound HTTP wait time independently of Redis.
async function waitForCache<T>(operation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Redis cache wait exceeded deadline")), cacheWaitMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const configuredBaseUrl = process.env.PUBLIC_BASE_URL;
const publicBaseUrl = configuredBaseUrl
  ? normalizePublicBaseUrl(configuredBaseUrl)
  : `http://localhost:${port}`;

function normalizePublicBaseUrl(value: string): string {
  const errorMessage = "PUBLIC_BASE_URL must be an HTTP or HTTPS URL without credentials, a query, or a fragment";
  // Reject configuration typos that the URL parser would silently strip.
  if (/[\x00-\x1f\x7f]/.test(value)) throw new Error(errorMessage);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(errorMessage);
  }

  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || /[?#]/.test(url.href)) {
    throw new Error(errorMessage);
  }

  return url.href.replace(/\/+$/, "");
}

app.use(express.json());

app.get("/", async (_req, res) => {
  try {
    const result = await pool.query("SELECT NOW()");
    return res.json(result.rows[0]);
  } catch (error) {
    console.error("HEALTH CHECK ERROR:", error);

    return res.status(500).json({
      message: "Database connection failed",
    });
  }
});

app.post("/shorten", async (req, res) => {
  try {
    const input = req.body?.url;

    if (typeof input !== "string" || !input.trim()) {
      return res.status(400).json({
        message: "URL is required",
      });
    }

    // WHATWG URL silently strips literal tab/newline characters. Reject them
    // instead of storing a raw destination that differs from its redirect.
    if (/[\x00-\x1f\x7f]/.test(input)) {
      return res.status(400).json({ message: "Invalid URL" });
    }
    const url = input.trim();

    try {
      const parsedUrl = new URL(url);

      if (!["http:", "https:"].includes(parsedUrl.protocol)) {
        return res.status(400).json({
          message: "Only HTTP and HTTPS URLs are allowed",
        });
      }
      // Destinations are returned by the public analytics endpoint; don't persist
      // embedded usernames/passwords or credentials in redirect Location headers.
      if (parsedUrl.username || parsedUrl.password) {
        return res.status(400).json({
          message: "URLs with embedded credentials are not allowed",
        });
      }
    } catch {
      return res.status(400).json({
        message: "Invalid URL",
      });
    }

    const data = await createShortUrl(url);

    return res.status(201).json({
      originalUrl: data.original_url,
      shortCode: data.short_code,
      shortUrl: `${publicBaseUrl}/${data.short_code}`,
    });
  } catch (error) {
    console.error("SHORTEN ERROR:", error);

    return res.status(500).json({
      message: "Something went wrong",
    });
  }
});

// Existing or manually imported rows must meet the same destination policy
// as new short links, even when Redis contains an identical value.
function safeRedirectDestination(originalUrl: string): string {
  try {
    if (/[\x00-\x1f\x7f]/.test(originalUrl)) throw new Error("Invalid destination");
    const url = new URL(originalUrl);
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password) {
      return url.href;
    }
  } catch {
    // Avoid logging the full malformed destination, which may contain secrets.
  }
  throw new Error("Stored redirect destination is invalid");
}

// Express otherwise handles HEAD using the GET route, counting link previews as visits.
app.head("/:shortCode", async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    const result = await pool.query(
      "SELECT original_url FROM urls WHERE short_code = $1",
      [req.params.shortCode]
    );
    if (result.rows.length === 0) {
      return res.status(404).end();
    }
    return res.redirect(safeRedirectDestination(result.rows[0].original_url));
  } catch (error) {
    console.error("REDIRECT ERROR:", error);
    return res.status(500).end();
  }
});

app.get("/:shortCode", async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    const { shortCode } = req.params;

    const result = await pool.query(
      `UPDATE urls
       SET visit_count = COALESCE(visit_count, 0) + 1
       WHERE short_code = $1
       RETURNING original_url`,
      [shortCode]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        message: "Short URL not found",
      });
    }

    const originalUrl = result.rows[0].original_url;
    const destination = safeRedirectDestination(originalUrl);

    // Keep optional cache entries separate from unrelated Redis keys.
    const cacheKey = `url-shortener:destination:${shortCode}`;
    let cachedUrl: string | null = null;
    let cacheReadSucceeded = false;
    if (redisClient.isReady) {
      try {
        cachedUrl = await waitForCache(redisClient.get(cacheKey));
        cacheReadSucceeded = true;
      } catch (error) {
        console.error("CACHE READ ERROR:", error);
      }
    }

    // PostgreSQL is authoritative; a stale cache entry may point at an old URL.
    if (cachedUrl !== null && cachedUrl === originalUrl) {
      console.log("Cache Hit");
      return res.redirect(destination);
    }

    console.log("Cache Miss");

    // A failed read is not evidence of a cache miss. Avoid another wait
    // against an already stalled Redis connection.
    if (cacheReadSucceeded && redisClient.isReady) {
      try {
        await waitForCache(redisClient.set(cacheKey, originalUrl, {
          expiration: { type: "EX", value: redirectCacheTtlSeconds },
        }));
      } catch (error) {
        console.error("CACHE WRITE ERROR:", error);
      }
    }

    return res.redirect(destination);
  } catch (error) {
    console.error("REDIRECT ERROR:", error);

    return res.status(500).json({
      message: "Something went wrong",
    });
  }
});

app.get("/analytics/:shortCode", async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    const { shortCode } = req.params;

    const result = await pool.query(
      `SELECT original_url,
              short_code,
              COALESCE(visit_count, 0) AS visit_count,
              created_at
       FROM urls
       WHERE short_code = $1`,
      [shortCode]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        message: "URL not found",
      });
    }

    return res.json(result.rows[0]);
  } catch (error) {
    console.error("ANALYTICS ERROR:", error);

    return res.status(500).json({
      message: "Something went wrong",
    });
  }
});

const handleJsonErrors: ErrorRequestHandler = (error, _req, res, next) => {
  if (error.type === "entity.parse.failed") {
    res.status(400).json({ message: "Invalid JSON request body" });
  } else if (error.type === "entity.too.large") {
    res.status(413).json({ message: "Request body is too large" });
  } else if (error.type === "charset.unsupported" || error.type === "encoding.unsupported") {
    res.status(415).json({ message: "Unsupported JSON charset or content encoding" });
  } else {
    next(error);
  }
};

app.use(handleJsonErrors);

connectRedis();

const server = app.listen(port, () => {
  console.log(`Server running on port ${port}`);
});

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;

  server.close(async (error) => {
    if (error) {
      console.error("Could not close URL Shortener HTTP server:", error);
      process.exitCode = 1;
    }
    // The cache is optional, and a stalled command must not prevent exit.
    try {
      if (redisClient.isOpen) redisClient.destroy();
    } catch (error) {
      console.error("Could not close Redis cache:", error);
      process.exitCode = 1;
    }
    try {
      await pool.end();
    } catch (error) {
      console.error("Could not close PostgreSQL pool:", error);
      process.exitCode = 1;
    }
  });
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
