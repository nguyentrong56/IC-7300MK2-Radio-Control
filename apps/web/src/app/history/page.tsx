import { connection } from "next/server";
import { chooseRadio, type RadioSummary } from "@/components/RadioSwitcher";
import { DeviceManagerError } from "@/server/device-manager";
import { requireSignIn } from "@/server/page-auth";
import { DEFAULT_DEVICE_ID, runtime } from "@/server/runtime";
import { HistoryView } from "./HistoryView";

export const metadata = { title: "History · Radio Control" };

export default async function HistoryPage({ searchParams }: { searchParams: Promise<{ radio?: string | string[] }> }) {
  await connection();
  const { user } = await requireSignIn();
  // History is in the database, so it shows even when the device manager is
  // down: then only the radio asked for (or the default) can be picked.
  let radios: RadioSummary[] = [];
  try {
    radios = (await (await runtime()).dm.listDevices()).map(({ id, name, model, connection_state }) => ({ id, name, model, connection_state }));
  } catch (e) {
    if (!DeviceManagerError.is(e)) throw e;
  }
  const requested = (await searchParams).radio;
  const id = chooseRadio(radios, requested) ?? (typeof requested === "string" ? requested : DEFAULT_DEVICE_ID);
  return <HistoryView key={id} user={user} deviceId={id} radios={radios} />;
}
