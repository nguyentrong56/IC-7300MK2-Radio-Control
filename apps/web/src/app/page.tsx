import { connection } from "next/server";
import { Console } from "@/components/Console";
import { chooseRadio, type RadioSummary } from "@/components/RadioSwitcher";
import { DeviceManagerError } from "@/server/device-manager";
import { runtime } from "@/server/runtime";
import { requireSignIn } from "@/server/page-auth";

export default async function Home({ searchParams }: { searchParams: Promise<{ radio?: string | string[] }> }) {
  await connection(); // always render with the radio's live state
  const { user } = await requireSignIn();
  try {
    const rt = await runtime();
    const radios: RadioSummary[] = (await rt.dm.listDevices()).map(({ id, name, model, connection_state }) => ({ id, name, model, connection_state }));
    const id = chooseRadio(radios, (await searchParams).radio);
    if (!id) return <Unreachable message="The device manager has no radios configured." notFound />;
    const initial = await rt.api.snapshot(id, user);
    // A new key per radio: switching starts the console afresh.
    return <Console key={id} initial={initial} radios={radios} />;
  } catch (e) {
    if (!DeviceManagerError.is(e)) throw e;
    return <Unreachable message={e.message} notFound={e.code === "NOT_FOUND"} />;
  }
}

/** The device manager is down or has no such radio: say so, and keep trying. */
function Unreachable({ message, notFound }: { message: string; notFound: boolean }) {
  return (
    <main style={{ maxWidth: 560, margin: "15vh auto", padding: 16 }}>
      <meta httpEquiv="refresh" content="3" />
      <div className="card">
        <h1 style={{ fontSize: 18, margin: "0 0 8px" }}>{notFound ? "No radio to show" : "Waiting for the device manager"}</h1>
        <p>{message}</p>
        <p className="muted small">
          {notFound
            ? "Add a radio to the device manager's config file (devices:)."
            : "Start it with npm run stack (or point DEVICE_MANAGER_URL at it). This page retries every 3 seconds."}
        </p>
      </div>
    </main>
  );
}
