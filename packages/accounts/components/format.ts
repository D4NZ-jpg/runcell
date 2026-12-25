const dateFormat = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});
const timeFormat = new Intl.DateTimeFormat(undefined, {
  hour: 'numeric',
  minute: '2-digit',
});
const relativeFormat = new Intl.RelativeTimeFormat(undefined, {
  numeric: 'auto',
});

export function formatDate(iso: string): string {
  return dateFormat.format(new Date(iso));
}

export function formatTime(iso: string): string {
  return timeFormat.format(new Date(iso));
}

export function formatAgo(iso: string): string {
  return formatRelative(iso, Math.round);
}

/** At least "in 1 minute", so a short wait never reads as "this minute". */
export function formatIn(iso: string): string {
  return formatRelative(iso, minutes => Math.max(1, Math.ceil(minutes)));
}

function formatRelative(
  iso: string,
  round: (minutes: number) => number,
): string {
  const minutes = round((Date.parse(iso) - Date.now()) / 60_000);
  return Math.abs(minutes) < 60
    ? relativeFormat.format(minutes, 'minute')
    : relativeFormat.format(Math.round(minutes / 60), 'hour');
}
