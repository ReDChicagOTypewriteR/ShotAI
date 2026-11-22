export interface ImageRegion {
  x: number
  y: number
  width: number
  height: number
}

async function loadImage(source: string) {
  const image = new Image()
  image.src = source
  await image.decode()
  return image
}

export async function prepareImageRegion(source: string, region: ImageRegion) {
  const original = await loadImage(source)
  const canvas = document.createElement('canvas')
  canvas.width = original.naturalWidth
  canvas.height = original.naturalHeight
  const x = Math.floor(region.x * canvas.width)
  const y = Math.floor(region.y * canvas.height)
  const width = Math.min(canvas.width - x, Math.max(1, Math.round(region.width * canvas.width)))
  const height = Math.min(canvas.height - y, Math.max(1, Math.round(region.height * canvas.height)))
  const crop = document.createElement('canvas')
  crop.width = width
  crop.height = height
  crop.getContext('2d')!.drawImage(original, x, y, width, height, 0, 0, width, height)
  const scale = Math.min(1, 1024 / Math.max(width, height))
  const dimensions = {
    width: Math.max(256, Math.round(width * scale / 64) * 64),
    height: Math.max(256, Math.round(height * scale / 64) * 64),
  }
  return {
    source: crop.toDataURL('image/png'),
    dimensions,
    async merge(edited: string) {
      const patch = await loadImage(edited)
      const context = canvas.getContext('2d')!
      context.drawImage(original, 0, 0)
      context.drawImage(patch, x, y, width, height)
      return { dataUrl: canvas.toDataURL('image/png'), width: canvas.width, height: canvas.height }
    },
  }
}
