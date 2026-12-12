const saoPaulo = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Sao_Paulo",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export function lossCivilDate(instant = new Date()) {
  return saoPaulo.format(instant);
}

export function nextLossCivilDate(instant = new Date()) {
  const date = new Date(lossCivilDate(instant) + "T00:00:00Z");
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}
