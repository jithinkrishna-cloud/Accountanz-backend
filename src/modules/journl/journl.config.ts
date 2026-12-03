import { env } from "../../config/env.js";
import { AppError } from "../../utils/app-error.js";

export interface JournlConfig {
  baseUrl: string;
  clientId: string;
  clientSecret: string;
  tokenKey: string;
}

export function journlConfigured(): boolean {
  return Boolean(env.JOURNL_API_BASE_URL && env.JOURNL_CLIENT_ID && env.JOURNL_CLIENT_SECRET && env.JOURNL_TOKEN_KEY);
}

export function journlConfig(): JournlConfig {
  const { JOURNL_API_BASE_URL: baseUrl, JOURNL_CLIENT_ID: clientId, JOURNL_CLIENT_SECRET: clientSecret, JOURNL_TOKEN_KEY: tokenKey } = env;
  if (!baseUrl || !clientId || !clientSecret || !tokenKey) throw new AppError("UNAVAILABLE", "JournL isn't configured");
  return { baseUrl, clientId, clientSecret, tokenKey };
}
