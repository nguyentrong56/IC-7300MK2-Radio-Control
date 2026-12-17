import { runtime } from "@/server/runtime";
import { handle } from "@/server/http";

export async function GET() {
  return handle(() => runtime().api.listDevices());
}
