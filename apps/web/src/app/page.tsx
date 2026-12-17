import { connection } from "next/server";
import { Console } from "@/components/Console";
import { DEFAULT_DEVICE_ID, runtime } from "@/server/runtime";

export default async function Home() {
  await connection(); // always render with the radio's live state
  const initial = await runtime().api.snapshot(DEFAULT_DEVICE_ID);
  return <Console initial={initial} />;
}
