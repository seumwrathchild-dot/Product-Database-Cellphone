const dateTime = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
  timeZone: "Asia/Dhaka",
  timeZoneName: "short",
});

export function StepUpdated({ at, alreadyUsed = false }: { at: string | null | undefined; alreadyUsed?: boolean }) {
  return (
    <div className="step-updated">
      {at ? <>Last updated · <time dateTime={at}>{dateTime.format(new Date(at))}</time></>
        : alreadyUsed || at === undefined ? "Last update time unavailable" : "No updates yet"}
    </div>
  );
}
