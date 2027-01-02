import { redactContext } from "./terminal-ai";

export type AiAttachment = { text: string } | { image: string };
export const acceptedFiles =
  ".txt,.log,.json,.yaml,.yml,.md,.csv,.sql,.conf,.ini,.toml,.sh,.png,.jpg,.jpeg,.webp";

export function imageType(file: File) {
  const ext = file.name.slice(file.name.lastIndexOf(".")).toLowerCase();
  if (!acceptedFiles.split(",").includes(ext))
    throw new Error("仅支持文本文件和 PNG、JPEG、WebP 图片");
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  return ext === ".png" || ext === ".webp" ? `image/${ext.slice(1)}` : "";
}

export function validateFiles(files: File[]) {
  if (files.length > 3) throw new Error("最多添加 3 个附件");
  let text = 0,
    images = 0;
  for (const file of files) {
    if (!file.size) throw new Error("不能添加空文件");
    if (imageType(file)) images += file.size;
    else text += file.size;
  }
  if (text > 48 * 1024)
    throw new Error("文本附件合计不能超过 48 KiB，请先截取需要分析的内容");
  if (images > 3 * 1024 * 1024) throw new Error("图片合计不能超过 3 MiB");
}

export async function readAttachment(file: File): Promise<AiAttachment> {
  const type = imageType(file);
  if (type) {
    const image = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(new Error("无法读取图片"));
      reader.readAsDataURL(file.slice(0, file.size, type));
    });
    const preview = new Image();
    preview.src = image;
    await preview.decode().catch(() => {
      throw new Error("图片无效或格式不受支持");
    });
    return { image };
  }
  const bytes = await file.arrayBuffer();
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error("请使用 UTF-8 编码的文本附件");
  }
  if (!text.trim() || text.includes("\0"))
    throw new Error("文本附件为空或含二进制数据");
  return { text: redactContext(text) };
}
