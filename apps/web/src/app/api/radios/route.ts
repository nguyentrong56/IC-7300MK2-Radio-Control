import type { NextRequest } from "next/server";
import { runtime } from "@/server/runtime";
import { handle } from "@/server/http";

export async function GET(req: NextRequest) {
  return handle(req, async () => (await runtime()).api.listDevices());
}
