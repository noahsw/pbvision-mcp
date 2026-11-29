// Vercel function. The build step compiles src/ to dist/ first.
import { handleFromEnv } from "../dist/app.js";

export const GET = (request) => handleFromEnv(request);
export const POST = (request) => handleFromEnv(request);
export const DELETE = (request) => handleFromEnv(request);
export const OPTIONS = (request) => handleFromEnv(request);
