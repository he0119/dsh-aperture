/**
 * 请求图片的尺寸：长截图缩到网关收得下的范围，且宿主问到的尺寸就是线上发出的尺寸。
 *
 * 尺寸怎么算由宿主的 `requestImageDimensions` 负责，这里钉的是本插件交给它的上限，以及那份结果
 * 真的经三种协议到了线上：附件服务替身按目标尺寸现编一张 PNG，网关是 `test/fake-gateway.ts`，
 * 断言读的是请求体里那张 PNG 自己的文件头，而不是本插件算出来的数。
 *
 * @module dsh-aperture/test/request-image
 */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import type { AttachmentStore, ImageAttachmentRef, ImageRequestTarget, RequestImageAttachment } from '@deepseek-ai/dsh-attachment';
import { createAssistantMessage, createUserMessage, type RequestMessage } from '@deepseek-ai/dsh-llm';
import { ApertureAdapter } from '../src/adapter/index.ts';
import type { PlannedRoute } from '../src/plan.ts';
import { resolveRoutes } from '../src/routes.ts';
import { buildRouteBaseUrl } from '../src/url.ts';
import { startFakeGateway, type FakeGateway } from './fake-gateway.ts';

/** 三种协议。 */
const PROTOCOLS = ['openai-completions', 'openai-responses', 'anthropic-messages'] as const;

/** 源图尺寸 → 期望发出的尺寸。 */
const CASES = [
  { name: '很长的竖图按高度缩', source: [1170, 7000], sent: [334, 2000] },
  { name: '很宽的横图按宽度缩', source: [6000, 600], sent: [2000, 200] },
  { name: '总像素没超、只有一边超', source: [2560, 1440], sent: [2000, 1125] },
  { name: '总像素与宽高同时超', source: [4000, 3000], sent: [2000, 1500] },
  { name: '比上限多一个像素', source: [2001, 2001], sent: [2000, 2000] },
  { name: '两边刚好 2000 像素，不变', source: [2000, 2000], sent: [2000, 2000] },
  { name: '小图不变，也不放大', source: [640, 480], sent: [640, 480] },
] as const;

/** 总像素上限；宽高上限之外仍要满足它。 */
const MAX_PIXELS = 4_194_304;

/** 单张图片的编码字节上限。 */
const MAX_IMAGE_BYTES = 1_048_576;

/** 一张指定尺寸的灰度 PNG。 */
function png(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const checksum = Buffer.alloc(4);
    checksum.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, checksum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.writeUInt8(8, 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc((width + 1) * height))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** 一张归一化之后的图片。 */
function imageRef(width: number, height: number): ImageAttachmentRef {
  return {
    attachmentId: `img-${width}x${height}` as ImageAttachmentRef['attachmentId'],
    mediaType: 'image/png',
    bytes: 3,
    width,
    height,
  };
}

/** 按目标尺寸现编 PNG 的附件服务；每次收到的目标都记进 `targets`。 */
function attachments(targets: ImageRequestTarget[]): AttachmentStore {
  return {
    readImageRequest: (ref: ImageAttachmentRef, target: ImageRequestTarget): Promise<RequestImageAttachment> => {
      targets.push(target);
      const data = png(target.width, target.height);
      return Promise.resolve({
        variantId: `${ref.attachmentId}@${target.width}x${target.height}` as RequestImageAttachment['variantId'],
        attachment: ref,
        data,
        mediaType: 'image/png',
        bytes: data.length,
        width: target.width,
        height: target.height,
        depth: 'uchar',
        space: 'srgb',
        hasAlpha: false,
      });
    },
  } as unknown as AttachmentStore;
}

/** 一条带图片的用户消息。 */
function userImage(ref: ImageAttachmentRef): RequestMessage {
  return createUserMessage({
    content: [{ type: 'text', text: '看图' }, { type: 'image', attachment: ref }],
    source: { kind: 'user' },
  });
}

/** 请求体里全部 PNG 的 base64，不管它们在哪种协议的哪个字段里。 */
function sentImages(body: unknown): string[] {
  return [...JSON.stringify(body).matchAll(/iVBORw0KGgo[A-Za-z0-9+/=]+/gu)].map((match) => match[0]);
}

/** 从 PNG 文件头读出宽高。 */
function sizeOf(base64: string): readonly [number, number] {
  const bytes = Buffer.from(base64, 'base64');
  return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
}

describe('请求图片的尺寸', () => {
  let gateway: FakeGateway;

  before(async () => {
    gateway = await startFakeGateway();
  });

  after(async () => {
    await gateway.close();
  });

  /** 一个只服务某种协议的适配器，模型接受图片。 */
  function serve(protocol: typeof PROTOCOLS[number], targets: ImageRequestTarget[]): { adapter: ApertureAdapter; provider: string } {
    const route = resolveRoutes('aperture').find((candidate) => candidate.protocol === protocol)!;
    const plan: PlannedRoute = {
      route,
      provider: {
        displayName: route.displayName,
        protocol,
        baseURL: buildRouteBaseUrl(gateway.url, protocol),
        headers: { authorization: 'Bearer test', 'x-api-key': 'test' },
        models: [{ id: 'm', name: 'M', input: ['text', 'image'] }],
      },
      models: [],
    };
    const plans = [plan];
    const store = attachments(targets);
    return {
      provider: route.id,
      adapter: new ApertureAdapter({
        routes: () => plans,
        attachments: () => store,
        logger: { error() {}, info() {}, warn() {}, debug() {} },
      }),
    };
  }

  /** 发一次请求，返回网关收到的请求体。 */
  async function send(adapter: ApertureAdapter, provider: string, messages: RequestMessage[]): Promise<unknown> {
    for await (const chunk of adapter.stream({ provider, model: 'm', messages })) {
      if (chunk.type === 'finish') assert.equal(chunk.reason.kind, 'stop', JSON.stringify(chunk.reason));
    }
    return gateway.calls().at(-1)?.body;
  }

  for (const protocol of PROTOCOLS) {
    for (const { name, source, sent } of CASES) {
      it(`${protocol}：${name}（${source.join('×')} → ${sent.join('×')}）`, async () => {
        const targets: ImageRequestTarget[] = [];
        const { adapter, provider } = serve(protocol, targets);
        const ref = imageRef(source[0], source[1]);
        const images = sentImages(await send(adapter, provider, [userImage(ref)]));

        assert.deepEqual(images.map(sizeOf), [sent]);
        const [width, height] = sizeOf(images[0]!);
        assert.ok(width * height <= MAX_PIXELS, '总像素上限仍然有效');
        // 短边按比例取整，因此比例误差不会超过短边的半个像素。
        const [long, short] = source[0] >= source[1] ? [0, 1] as const : [1, 0] as const;
        const exact = source[short] * sizeOf(images[0]!)[long] / source[long];
        assert.ok(Math.abs(sizeOf(images[0]!)[short] - exact) <= 0.5, '宽高比不变');
        assert.equal(targets[0]?.maxImageBytes, MAX_IMAGE_BYTES, '单张字节上限仍然有效');

        // 电脑操作按宿主问到的这个尺寸换算截图坐标，它必须就是线上那张图的尺寸。
        assert.deepEqual(adapter.imageRequestTarget(provider, 'm', ref), targets[0]);
      });
    }

    it(`${protocol}：同一张图在后续轮次里逐字节不变，提示词缓存不会断`, async () => {
      const { adapter, provider } = serve(protocol, []);
      const first = userImage(imageRef(1170, 7000));
      const answer = createAssistantMessage({
        content: [{ type: 'text', text: 'pong' }],
        source: { provider, model: 'm' },
      });
      const [before] = sentImages(await send(adapter, provider, [first]));
      const later = sentImages(await send(adapter, provider, [first, answer, userImage(imageRef(6000, 600))]));

      assert.equal(later.length, 2);
      assert.equal(later[0], before);
    });
  }
});
