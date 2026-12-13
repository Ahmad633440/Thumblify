const requestTimeoutMs = 90_000;

function aspectRatioToSize(aspectRatio = '16:9') {
    switch (aspectRatio) {
        case '1:1':
            return { width: 1024, height: 1024 };
        case '9:16':
            return { width: 720, height: 1280 };
        default:
            return { width: 1280, height: 720 };
    }
}

function getCloudflareConfig() {
    const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
    const apiToken = process.env.CLOUDFLARE_API_TOKEN;
    const model = process.env.CLOUDFLARE_IMAGE_MODEL;

    if (!accountId?.trim() || !apiToken?.trim() || !model?.trim()) {
        throw new Error('Cloudflare image generation is not configured on the server.');
    }
    return { accountId: accountId.trim(), apiToken, model: model.trim() };
}

function getImageMimeType(buffer: Buffer) {
    if (buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
        return 'image/png';
    }
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
        return 'image/jpeg';
    }
    if (
        buffer.toString('ascii', 0, 4) === 'RIFF' &&
        buffer.toString('ascii', 8, 12) === 'WEBP'
    ) {
        return 'image/webp';
    }
}

function imageBase64ToResult(image: string) {
    const base64 = image.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '');
    const buffer = Buffer.from(base64, 'base64');
    if (!buffer.length) {
        throw new Error('Cloudflare returned an empty image.');
    }

    const mimeType = getImageMimeType(buffer);
    if (!mimeType) {
        throw new Error('Cloudflare returned an invalid image.');
    }

    return {
        base64: buffer.toString('base64'),
        mimeType,
    };
}

function dataUrlToBase64(imageDataUrl: string) {
    const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/.exec(imageDataUrl);
    if (!match) {
        throw new Error('The input must be a base64-encoded image.');
    }

    const buffer = Buffer.from(match[2], 'base64');
    if (!getImageMimeType(buffer)) {
        throw new Error('The input image is empty or invalid.');
    }
    return buffer.toString('base64');
}

async function requestCloudflareImage(
    prompt: string,
    aspectRatio: string,
    inputImage?: string,
) {
    const { accountId, apiToken, model } = getCloudflareConfig();
    const { width, height } = aspectRatioToSize(aspectRatio);
    const isFluxSchnell = model.toLowerCase().endsWith('/flux-1-schnell');
    const payload: Record<string, unknown> = isFluxSchnell
        ? { prompt, steps: 4 }
        : { prompt, width, height, num_steps: 20, guidance: 7.5 };

    if (inputImage) {
        payload.image_b64 = dataUrlToBase64(inputImage);
    }

    const encodedModel = model.split('/').map(encodeURIComponent).join('/');
    const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${encodedModel}`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), requestTimeoutMs);

    let response: Response;
    try {
        response = await fetch(endpoint, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${apiToken}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify(payload),
            signal: controller.signal,
        });
    } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') {
            throw new Error('Cloudflare image generation timed out. Please try again.');
        }
        throw new Error('Could not reach Cloudflare image generation. Please try again.');
    } finally {
        clearTimeout(timeout);
    }

    const result = await response.json().catch(() => null) as {
        success?: boolean;
        result?: { image?: string };
        errors?: Array<{ message?: string }>;
    } | null;
    const providerMessage = result?.errors?.map((error) => error.message || '').join(' ') || '';

    if (!response.ok || result?.success === false) {
        console.error('Cloudflare Workers AI image request failed', { status: response.status });
        if (response.status === 401) {
            throw new Error('Cloudflare rejected the API token. Check its Workers AI permissions.');
        }
        if (response.status === 403) {
            throw new Error('Cloudflare denied access. Check the account ID and token permissions.');
        }
        if (/daily|neurons|quota|limit/i.test(providerMessage)) {
            throw new Error('Cloudflare Workers AI daily usage limit reached. Try again after the daily reset.');
        }
        if (response.status === 429) {
            throw new Error('Cloudflare image generation is rate limited. Please try again later.');
        }
        throw new Error('Cloudflare image generation failed. Please try again.');
    }

    if (typeof result?.result?.image !== 'string' || !result.result.image) {
        throw new Error('Cloudflare returned an empty image.');
    }
    return imageBase64ToResult(result.result.image);
}

export async function generateHuggingFaceImage(prompt: string, aspectRatio = '16:9') {
    return requestCloudflareImage(prompt, aspectRatio);
}

export async function generateHuggingFaceImageFromImage(
    imageDataUrl: string,
    prompt: string,
    aspectRatio = '16:9',
) {
    return requestCloudflareImage(prompt, aspectRatio, imageDataUrl);
}
