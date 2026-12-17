import type { Device } from "@/lib/types";

/** What the switcher needs to know about each radio. */
export type RadioSummary = Pick<Device, "id" | "name" | "model" | "connection_state">;

/**
 * Links to every radio the device manager has, for the console or the
 * history page. Shown only when there is more than one.
 */
export function RadioSwitcher({ radios, current, path = "/" }: { radios: RadioSummary[]; current: string; path?: string }) {
  if (radios.length < 2) return null;
  return (
    <nav className="radio-switcher" aria-label="Radios">
      {radios.map((r) => {
        const here = r.id === current;
        const state = r.connection_state === "online" ? "online" : r.connection_state === "degraded" ? "degraded" : "offline";
        return (
          <a
            key={r.id}
            href={`${path}?radio=${encodeURIComponent(r.id)}`}
            aria-current={here ? "page" : undefined}
            className={here ? "current" : undefined}
            title={`${r.model} · ${state}`}
          >
            <span className={`dot ${state}`} aria-hidden />
            {r.name}
            <span className="sr-only"> ({state})</span>
          </a>
        );
      })}
    </nav>
  );
}

/** The radio a page shows: the one asked for, else the first. */
export function chooseRadio(radios: RadioSummary[], requested: string | string[] | undefined): string | undefined {
  const want = Array.isArray(requested) ? requested[0] : requested;
  if (want && radios.some((r) => r.id === want)) return want;
  return radios[0]?.id;
}
