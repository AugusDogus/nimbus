import { shareInspect } from "@/server/routes/files-inspect";

type Context = { params: Promise<{ token: string }> };

/** What a public link's file holds, under its endpoint so it receives its unlock and transfer cookies. */
export async function GET(request: Request, context: Context) {
  const { token } = await context.params;
  return shareInspect(request, token);
}
