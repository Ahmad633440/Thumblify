const MODEL =
  process.env.CLOUDFLARE_IMG2IMG_MODEL ?? "@cf/runwayml/stable-diffusion-v1-5-img2img";
const MAX_BYTES = 5 * 1024 * 1024; // 5 MB input limit

export async function imageToBase64(source: string | File): Promise<string> {
  let buf: Buffer;

  if (typeof source === "string") {
    const url = new URL(source);
    if (!["http:", "https:"].includes(url.protocol)) throw new Error("Invalid image URL");
    const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error("Could not download the image URL");
    if (!(res.headers.get("content-type") ?? "").startsWith("image/"))
      throw new Error("URL is not an image");
    buf = Buffer.from(await res.arrayBuffer());
  } else {
    if (!source.type.startsWith("image/")) throw new Error("File is not an image");
    buf = Buffer.from(await source.arrayBuffer());
  }

  if (buf.length > MAX_BYTES) throw new Error("Image is larger than 5 MB");
  return buf.toString("base64");
}

export async function recreateThumbnail(opts: {
  imageB64: string;
  prompt: string;
  strength?: number; // 0..1, lower = closer to the original
}): Promise<string> {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!accountId || !token) throw new Error("Cloudflare credentials are missing");

  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${MODEL}`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        prompt: opts.prompt,
        negative_prompt: "blurry, low quality, distorted, watermark, text",
        image_b64: opts.imageB64,
        strength: opts.strength ?? 0.65,
        num_steps: 20, // model max
        guidance: 7.5,
        width: 768,
        height: 432, // 16:9, multiples of 8
      }),
    }
  );

  if (!res.ok) {
    const status = res.status;
    console.error("Cloudflare img2img error", status, await res.text());
    if (status === 401 || status === 403) throw new Error("Cloudflare token is invalid or lacks Workers AI permission");
    if (status === 429) throw new Error("Free daily limit reached, try again later");
    throw new Error("Image generation failed");
  }

  // The model returns raw PNG bytes; handle a JSON base64 response as a fallback.
  const type = res.headers.get("content-type") ?? "";
  if (type.includes("application/json")) {
    const json = await res.json();
    const b64 = json?.result?.image ?? json?.image;
    if (!b64) throw new Error("Empty image response");
    return `data:image/png;base64,${b64}`;
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  if (!bytes.length) throw new Error("Empty image response");
  return `data:image/png;base64,${bytes.toString("base64")}`;
}