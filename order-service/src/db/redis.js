import Redis from "ioredis";

let redisClient = null;

if (process.env.REDIS_HOST) {
  redisClient = new Redis({
    host: process.env.REDIS_HOST,
    port: Number(process.env.REDIS_PORT || 6379),
    password: process.env.REDIS_PASSWORD || undefined,
    maxRetriesPerRequest: 1,
    connectTimeout: Number(process.env.REDIS_CONNECT_TIMEOUT_MS || 2000),
    commandTimeout: Number(process.env.REDIS_COMMAND_TIMEOUT_MS || 2000),
    enableOfflineQueue: false,
  });

  redisClient.on("connect", () => {
    console.log("Redis Connected (Order Service Streams)");
  });

  redisClient.on("error", (err) => {
    console.error("Order Service Redis Error:", err.message);
  });
}

export default redisClient;
