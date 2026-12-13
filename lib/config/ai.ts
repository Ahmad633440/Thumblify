import {
    InferenceClient,
    InferenceClientHubApiError,
    InferenceClientProviderApiError,
} from '@huggingface/inference';

const requestTimeoutMs = 90_000;

function aspectRatioToSize(aspectRatio = '16:9', isTurbo = false) {
    if (isTurbo) {
        switch (aspectRatio) {
            case '1:1':
                return { width: 1024, height: 1024 };
            case '9:16':
                return { width: 720, height: 1280 };
            default:
                return { width: 1280, height: 720 };
        }
    }

    switch (aspectRatio) {
        case '1:1':
            return { width: 1328, height: 1328 };
        case '9:16':
            return { width: 928, height: 1664 };
        default:
            return { width: 1664, height: 928 };
    }
}

function editAspectRatioToSize(aspectRatio = '16:9') {
    switch (aspectRatio) {
        case '1:1':
            return { width: 1024, height: 1024 };
        case '9:16':
            return { width: 864, height: 1536 };
        default:
            return { width: 1536, height: 864 };
    }
}

function getHttpStatus(error: unknown) {
    if (
        error instanceof InferenceClientProviderApiError ||
        error instanceof InferenceClientHubApiError
    ) {
        return error.httpResponse.status;
    }
}

function getPublicError(error: unknown) {
    switch (getHttpStatus(error)) {
        case 401:
            return 'Hugging Face rejected the server token. Check its Inference Providers permission.';
        case 402:
            return 'Hugging Face Inference Providers credits are exhausted. Check your account billing.';
        case 403:
            return 'Hugging Face denied access. Check the token permissions and provider settings.';
        case 429:
            return 'Image generation is rate limited. Please wait a moment and try again.';
        case 503:
            return 'The image model is loading or temporarily unavailable. Please try again shortly.';
        default:
            if (error instanceof Error && error.name === 'AbortError') {
                return 'Image generation timed out. Please try again.';
            }
            if (error instanceof TypeError) {
                return 'Could not reach the image provider. Please check the connection and try again.';
            }
            return 'Image generation failed. Please try again.';
    }
}

function getApiKey() {
    const apiKey = process.env.HUGGINGFACE_API_KEY;
    if (!apiKey?.trim()) {
        throw new Error('Missing HUGGINGFACE_API_KEY on the server.');
    }
    return apiKey;
}

function getImageModel() {
    const model = process.env.HUGGINGFACE_MODEL;
    if (!model?.trim()) {
        throw new Error('Missing HUGGINGFACE_MODEL on the server.');
    }
    return model.trim();
}

function getImageEditModel() {
    return `${getImageModel()}-Edit`;
}

async function requestImage<T>(
    request: (client: InferenceClient, signal: AbortSignal) => Promise<T>,
) {
    const client = new InferenceClient(getApiKey());

    for (let attempt = 0; attempt < 2; attempt += 1) {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), requestTimeoutMs);

        try {
            return await request(client, controller.signal);
        } catch (error) {
            if (getHttpStatus(error) === 503 && attempt === 0) {
                await new Promise((resolve) => setTimeout(resolve, 1000));
                continue;
            }
            throw new Error(getPublicError(error));
        } finally {
            clearTimeout(timeout);
        }
    }

    throw new Error(getPublicError(new Error('Image provider unavailable')));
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

async function imageBlobToResult(image: Blob) {
    if (!image.size) {
        throw new Error('The image provider returned an empty image.');
    }

    const buffer = Buffer.from(await image.arrayBuffer());
    const mimeType = getImageMimeType(buffer);
    if (!mimeType) {
        throw new Error('The image provider returned an invalid image.');
    }

    return {
        base64: buffer.toString('base64'),
        mimeType,
    };
}

function dataUrlToBlob(imageDataUrl: string) {
    const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/.exec(imageDataUrl);
    if (!match) {
        throw new Error('The input must be a base64-encoded image.');
    }

    const buffer = Buffer.from(match[2], 'base64');
    if (!getImageMimeType(buffer)) {
        throw new Error('The input image is empty or invalid.');
    }
    return new Blob([buffer], { type: match[1] });
}

export async function generateHuggingFaceImage(prompt: string, aspectRatio = '16:9') {
    const model = getImageModel();
    const isTurbo = model.toLowerCase() === 'tongyi-mai/z-image-turbo';
    const { width, height } = aspectRatioToSize(aspectRatio, isTurbo);
    const image = await requestImage((client, signal) =>
        client.textToImage(
            {
                provider: 'fal-ai',
                model,
                inputs: prompt,
                parameters: {
                    image_size: { width, height },
                    num_inference_steps: isTurbo ? 8 : 30,
                    guidance_scale: isTurbo ? 0 : 2.5,
                    output_format: 'png',
                },
            },
            { retry_on_error: false, signal },
        ),
    );

    return imageBlobToResult(image);
}

export async function generateHuggingFaceImageFromImage(
    imageDataUrl: string,
    prompt: string,
    aspectRatio = '16:9',
) {
    const { width, height } = editAspectRatioToSize(aspectRatio);
    const image = await requestImage((client, signal) =>
        client.imageToImage(
            {
                provider: 'wavespeed',
                model: getImageEditModel(),
                inputs: dataUrlToBlob(imageDataUrl),
                parameters: {
                    prompt,
                    size: `${width}*${height}`,
                    output_format: 'png',
                },
            },
            { retry_on_error: false, signal },
        ),
    );

    return imageBlobToResult(image);
}
