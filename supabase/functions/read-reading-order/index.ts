import "jsr:@supabase/functions-js/edge-runtime.d.ts";

// Reads a photo / screenshot of the "reading first" timetable (who reads 1st and 2nd on each weekday)
// and returns it as JSON, with every name matched to the class lists the app sends. Admin only.
const ANTHROPIC_API_KEY = Deno.env.get('ANTHROPIC_API_KEY') ?? '';
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, apikey, content-type' };
const JSON_HEADERS = { 'Content-Type': 'application/json', ...CORS };
const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

async function isAdmin(req: Request): Promise<boolean> {
  const auth = req.headers.get('authorization') ?? '';
  if (!auth.toLowerCase().startsWith('bearer ')) return false;
  const r = await fetch(`${Deno.env.get('SUPABASE_URL')}/auth/v1/user`, {
    headers: { apikey: Deno.env.get('SUPABASE_ANON_KEY') ?? '', authorization: auth },
  });
  if (!r.ok) return false;
  const u = await r.json();
  return u?.app_metadata?.role === 'admin';
}

const norm = (s: string) => String(s ?? '').toLowerCase().replace(/[^a-z\s]/g, ' ').replace(/\s+/g, ' ').trim();

// Match a name read from the picture to the closest name in the class list (or null)
function matchName(raw: unknown, roster: string[]): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const n = norm(raw);
  const exact = roster.find((r) => norm(r) === n);
  if (exact) return exact;
  const toks = new Set(n.split(' ').filter(Boolean));
  let best: string | null = null, bestScore = 0;
  for (const r of roster) {
    const rt = norm(r).split(' ').filter(Boolean);
    const hit = rt.filter((t) => toks.has(t)).length;
    const score = hit / Math.max(rt.length, toks.size);
    if (hit > 0 && score > bestScore) { best = r; bestScore = score; }
  }
  return bestScore >= 0.34 ? best : null;
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
  if (!(await isAdmin(req))) return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: JSON_HEADERS });

  try {
    const { image, mediaType, defaultClass, classes } = await req.json();
    if (!image || typeof image !== 'string' || image.length > 6_000_000) {
      return new Response(JSON.stringify({ error: 'Picture missing or too large' }), { status: 400, headers: JSON_HEADERS });
    }
    const rosters: Record<string, string[]> = {};
    for (const [c, list] of Object.entries(classes ?? {})) if (Array.isArray(list)) rosters[c] = (list as unknown[]).map(String);

    const prompt = `This picture shows a weekly "reading first" timetable for Quran (Hifz) classes: for each weekday it says which student reads FIRST and which reads SECOND.

The classes and their students are:
${Object.entries(rosters).map(([c, l]) => `${c}: ${l.join('; ')}`).join('\n')}

Read the picture and answer with JSON ONLY, in exactly this shape:
{"classes":{"<CLASS NAME>":{"Mon":["<first reader>","<second reader>"],"Tue":["...","..."]}}}

Rules:
- Use the weekday keys Mon, Tue, Wed, Thu, Fri, Sat, Sun, and only include days that appear in the picture.
- Each day has two entries: [first reader, second reader]. Use null if one is missing or unreadable.
- Write every name EXACTLY as it appears in the class list above (the picture may use short names, first names or nicknames - pick the matching student).
- If the picture has headings like "Hifz A" / "Hifz B" use the matching class name from the list. If it shows only one class, use "${defaultClass ?? ''}".
- Do not invent anything. No explanation, no markdown - JSON only.`;

    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: 'claude-sonnet-5-5',
        max_tokens: 2000,
        messages: [{ role: 'user', content: [
          { type: 'image', source: { type: 'base64', media_type: mediaType || 'image/jpeg', data: image } },
          { type: 'text', text: prompt },
        ] }],
      }),
    });
    if (!response.ok) {
      return new Response(JSON.stringify({ error: 'Reading service error ' + response.status }), { status: 502, headers: JSON_HEADERS });
    }
    const data = await response.json();
    const text: string = data.content?.[0]?.text ?? '';
    const a = text.indexOf('{'), b = text.lastIndexOf('}');
    if (a < 0 || b < a) return new Response(JSON.stringify({ classes: {} }), { headers: JSON_HEADERS });
    const parsed = JSON.parse(text.slice(a, b + 1));

    // keep only known classes / weekdays and snap every name to the real class list
    const out: Record<string, Record<string, (string | null)[]>> = {};
    for (const [c, days] of Object.entries(parsed?.classes ?? {})) {
      const key = Object.keys(rosters).find((k) => norm(k) === norm(c)) ?? (Object.keys(rosters).length === 1 ? Object.keys(rosters)[0] : null);
      if (!key) continue;
      for (const d of DAYS) {
        const v = (days as Record<string, unknown>)?.[d];
        if (!Array.isArray(v)) continue;
        (out[key] ??= {})[d] = [matchName(v[0], rosters[key]), matchName(v[1], rosters[key])];
      }
    }
    return new Response(JSON.stringify({ classes: out }), { headers: JSON_HEADERS });
  } catch (e) {
    return new Response(JSON.stringify({ error: String(e) }), { status: 500, headers: JSON_HEADERS });
  }
});
