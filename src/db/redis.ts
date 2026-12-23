import "dotenv/config";
import { createClient } from "redis";

export const redisClient = createClient({
  url: process.env.REDIS_URL || "redis://localhost:6379",
  // Cache operations should fail rather than queue while Redis is reconnecting.
  disableOfflineQueue: true,
  // A timed-out HTTP cache wait does not cancel an already-sent Redis command.
  // Bound pending optional cache work while a ready connection is stalled.
  commandsQueueMaxLength: 256,
});

redisClient.on("error", (err) => {
  console.error("Redis Error:", err);
});

export async function connectRedis() {
  try {
    await redisClient.connect();
    console.log("Redis Connected");
  } catch (error) {
    console.error("Could not connect to Redis. Redirects will use PostgreSQL:", error);
  }
}
