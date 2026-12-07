// NSE session clock in IST. Regular session 09:15-15:30, pre-open 09:00-09:15.
// Holidays: NSE capital-market list (weekday holidays only).
const HOLIDAYS: Record<string, string> = {
  "2026-01-15": "Municipal Corporation Election - Maharashtra",
  "2026-01-26": "Republic Day",
  "2026-03-03": "Holi",
  "2026-03-26": "Shri Ram Navami",
  "2026-03-31": "Shri Mahavir Jayanti",
  "2026-04-03": "Good Friday",
  "2026-04-14": "Dr. Baba Saheb Ambedkar Jayanti",
  "2026-05-01": "Maharashtra Day",
  "2026-05-28": "Bakri Id",
  "2026-06-26": "Muharram",
  "2026-09-14": "Ganesh Chaturthi",
  "2026-10-02": "Mahatma Gandhi Jayanti",
  "2026-10-20": "Dussehra",
  "2026-11-10": "Diwali-Balipratipada",
  "2026-11-24": "Prakash Gurpurb Sri Guru Nanak Dev",
  "2026-12-25": "Christmas",
};

export type MarketStatus = { state: "open" | "pre-open" | "closed"; label: string; istTime: string };

export function marketStatus(now = new Date()): MarketStatus {
  const ist = new Date(now.getTime() + 19800_000);
  const date = ist.toISOString().slice(0, 10);
  const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const dow = ist.getUTCDay();
  const istTime = ist.toISOString().slice(11, 16);
  if (dow === 0 || dow === 6) return { state: "closed", label: "Weekend", istTime };
  if (HOLIDAYS[date]) return { state: "closed", label: `Holiday: ${HOLIDAYS[date]}`, istTime };
  if (mins >= 9 * 60 + 15 && mins < 15 * 60 + 30) return { state: "open", label: "Market open", istTime };
  if (mins >= 9 * 60 && mins < 9 * 60 + 15) return { state: "pre-open", label: "Pre-open", istTime };
  return { state: "closed", label: mins < 9 * 60 ? "Opens 09:15" : "Closed for the day", istTime };
}
