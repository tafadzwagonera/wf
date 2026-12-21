export const LOG_TEXT_MAX = 80;
export const LOG_AGENT_TEXT_MAX = 120;

export const truncateLogText = (text: string, maxLength: number): string => {
  const flat = text.replaceAll('\r', '\\r').replaceAll('\n', '\\n');
  return flat.length > maxLength ? `${flat.slice(0, maxLength - 3)}...` : flat;
};
