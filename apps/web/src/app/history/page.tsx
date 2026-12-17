import { connection } from "next/server";
import { requireSignIn } from "@/server/page-auth";
import { DEFAULT_DEVICE_ID } from "@/server/runtime";
import { HistoryView } from "./HistoryView";

export const metadata = { title: "History · Radio Control" };

export default async function HistoryPage() {
  await connection();
  const { user } = await requireSignIn();
  return <HistoryView user={user} deviceId={DEFAULT_DEVICE_ID} />;
}
