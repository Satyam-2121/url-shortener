# URL Shortener API

A learning-oriented URL Shortener built with TypeScript, Express.js, PostgreSQL, Redis, and Docker.

The application allows users to generate short URLs, redirect visitors efficiently using Redis caching, and track click analytics. It demonstrates backend engineering concepts including API design, database modeling, caching strategies, containerization, and scalable application architecture.

---

## Live Architecture

```text
                ┌─────────────┐
                │   Client    │
                └──────┬──────┘
                       │
                       ▼
              ┌────────────────┐
              │   Express API  │
              └───────┬────────┘
                      │
         ┌────────────┴────────────┐
         ▼                         ▼
  ┌──────────────┐         ┌──────────────┐
  │    Redis     │         │ PostgreSQL   │
  │    Cache     │         │   Database   │
  └──────────────┘         └──────────────┘
```

---

## Features

### URL Management

* Generate unique short URLs
* Store original URLs in PostgreSQL
* Fast URL lookup and redirection

### Performance

* PostgreSQL resolves each redirect and increments its visit count in one query.
* Redis holds short-lived destination entries under `url-shortener:destination:<shortCode>`
  but does not replace that query. Existing unprefixed entries with a TTL expire
  naturally; the service neither reads nor deletes them.
  PostgreSQL remains authoritative if Redis is unavailable or an entry is stale.
  Redirects wait at most 300 ms per optional cache operation (read and refill),
  even if the Redis socket still reports ready. A failed read skips the refill.
  This bounds the request's wait;
  a command Redis already received may still complete later.
* HEAD previews do not increment visit counts.

### Analytics

* Click tracking
* Visit count monitoring
* URL metadata retrieval

### Infrastructure

* Dockerized application
* Docker Compose support
* Environment-based configuration

---

## Tech Stack

| Category         | Technologies   |
| ---------------- | -------------- |
| Language         | TypeScript     |
| Runtime          | Node.js        |
| Framework        | Express.js     |
| Database         | PostgreSQL     |
| Cache            | Redis          |
| Containerization | Docker         |
| Development      | ts-node-dev    |
| Utilities        | NanoID, dotenv |

---

## Project Structure

```text
url-shortener
│
├── src
│   ├── services
│   │   └── url.service.ts
│   │
│   ├── db
│   │   ├── postgres.ts
│   │   └── redis.ts
│   │
│   └── server.ts
│
├── Dockerfile
├── docker-compose.yml
├── package.json
├── tsconfig.json
├── .env
└── README.md
```

---

## Database Schema

```sql
CREATE TABLE urls (
    id SERIAL PRIMARY KEY,
    original_url TEXT NOT NULL,
    short_code VARCHAR(10) UNIQUE NOT NULL,
    visit_count INTEGER DEFAULT 0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
```

---

## Request Lifecycle

### URL Creation

```text
POST /shorten
      │
      ▼
Generate NanoID
      │
      ▼
Store URL in PostgreSQL
      │
      ▼
Return Short URL
```

### URL Redirection

```text
GET /:shortCode
      │
      ▼
PostgreSQL UPDATE visit_count RETURNING original_url
      │
      ├── database error → 500
      ├── no matching row → 404
      │
      ▼
Optional Redis read (only when ready)
      │
      ├── matching hit → use DB-authorized cached URL
      ├── successful miss or stale hit → attempt cache refill
      └── unavailable or failed read → skip refill
      │
      ▼
302 Redirect to DB-authorized destination
```

Every GET reads PostgreSQL and records the visit in the same statement, even
on a cache hit. A Redis failure cannot bypass PostgreSQL authorization.
Redis reads and refills are optional and bounded. HEAD uses a PostgreSQL
SELECT only, returns the same destination if present, and never increments
the visit counter.

---

## API Endpoints

### Create Short URL

```http
POST /shorten
```

Request:

```json
{
  "url": "https://google.com"
}
```

Response:

```json
{
  "originalUrl": "https://google.com",
  "shortCode": "Ab12Cd",
  "shortUrl": "http://localhost:3000/Ab12Cd"
}
```

---

### Redirect URL

```http
GET /:shortCode
```

Example:

```http
GET /Ab12Cd
```

Response:

```text
302 Redirect
```

---

### Analytics

```http
GET /analytics/:shortCode
```

Response:

```json
{
  "original_url": "https://google.com",
  "short_code": "Ab12Cd",
  "visit_count": 15,
  "created_at": "2026-06-09T12:00:00.000Z"
}
```

---

## Environment Variables

```env
PORT=3000
PUBLIC_BASE_URL=https://short.example.com

DB_USER=satyamsingh
DB_HOST=localhost
DB_NAME=url_shortener
DB_PORT=5432
DB_PASSWORD=your_password
REDIS_URL=redis://localhost:6379
```

Set `PUBLIC_BASE_URL` to the externally reachable HTTP or HTTPS address of the
service. For a prefix like `/links`, configure the reverse proxy to strip that
prefix before forwarding requests. A trailing slash is optional. The address must
omit credentials, a query, and a fragment. For local development, the default
is `http://localhost:<PORT>`.

---

## Local Development

Install dependencies:

```bash
npm install
```

Start PostgreSQL:

```bash
brew services start postgresql@17
```

Start Redis:

```bash
brew services start redis
```

Run development server:

```bash
npm run dev
```

---

## Docker Deployment

Build and start all services:

```bash
docker compose up --build
```

The container builds the TypeScript API and runs the compiled server. Only
runtime dependencies are installed in the final image.

Compose supplies database credentials and service addresses. The API waits for
PostgreSQL to become ready and serves requests while Redis is unavailable.
Use `docker compose up --build app` to start the API and PostgreSQL only.
PostgreSQL creates the `urls` table in a fresh database. The bundled
credentials are for local development. PostgreSQL only
runs `db/init.sql` when initializing an empty data directory; for an existing
database without the table, run:

```bash
docker compose exec -T postgres psql -U satyamsingh -d url_shortener < db/init.sql
```

Stop services:

```bash
docker compose down
```

---

## Engineering Concepts Demonstrated

* REST API Development
* Backend Architecture
* PostgreSQL Integration
* Redis Cache-Aside Pattern
* Docker Containerization
* Analytics Tracking
* Environment Configuration
* Database Design
* Scalable Service Design

---

## Deployment limits

The current API is a private development demo, not a hardened public service.
It has no authentication, per-user ownership checks, rate limiting, or abuse
reporting. Anyone who can reach it can create links, resolve them, and read the
original URL and visit count for a known short code via the analytics endpoint.

New destinations reject embedded usernames and passwords, but ordinary URLs
can still contain private query parameters or access tokens. Never shorten
private or credential-bearing URLs in this demo. Keep it on a trusted network
until access control, traffic limits, and abuse handling are implemented.

## Future Enhancements

* Custom aliases
* URL expiration
* User authentication
* JWT authorization
* Rate limiting
* Swagger documentation
* CI/CD pipeline
* Kubernetes deployment
* Monitoring and observability
* Distributed caching strategies

---

## Author

### Satyam Singh

Backend Developer focused on TypeScript, Distributed Systems, PostgreSQL, Redis, Docker, and Scalable Backend Engineering.

GitHub: https://github.com/Satyam-2121

---

## Testing

To verify that the API can query PostgreSQL, run:

```sh
curl --fail-with-body -i http://localhost:3000/
```

A healthy API returns HTTP 200 with the database timestamp. This check does
not require Redis. Redis is optional for redirects.

From the repository root, run the automated tests and check TypeScript:

```sh
npm ci
npm test
npx tsc --noEmit
```

The Redis disconnect test starts a temporary loopback server. Install
`redis-server` and put it on your PATH to run that test; otherwise it is skipped.

The optional Redis client also caps pending commands at 256. If that queue
fills during a stalled connection, additional cache commands fail quickly;
redirects still use the destination returned by PostgreSQL.

On SIGINT or SIGTERM the server stops accepting new HTTP requests, drains
active requests, then closes the optional Redis cache and PostgreSQL pool.
