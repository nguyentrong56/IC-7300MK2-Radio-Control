import { connection } from "next/server";
import { Console } from "@/components/Console";
import { DeviceManagerError } from "@/server/device-manager";
import { DEFAULT_DEVICE_ID, runtime } from "@/server/runtime";

export default async function Home() {
  await connection(); // always render with the radio's live state
  try {
    const initial = await runtime().api.snapshot(DEFAULT_DEVICE_ID);
    return <Console initial={initial} />;
  } catch (e) {
    if (!(e instanceof DeviceManagerError)) throw e;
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
            ? `The device manager has no radio with the id "${DEFAULT_DEVICE_ID}". Check its config file.`
            : "Start it with npm run stack (or point DEVICE_MANAGER_URL at it). This page retries every 3 seconds."}
        </p>
      </div>
    </main>
  );
}
