export const SHOW_URBAN_PLANNER = true;
export const SHOW_EXTERNAL_FEED_TELEMETRY = true;

export function isVisibleMonitoringText(text: string): boolean {
  return SHOW_EXTERNAL_FEED_TELEMETRY || !/(?:\b|_)(?:nea|rainfall|raining|lta|traffic|taxi)(?:\b|_)/i.test(text);
}
