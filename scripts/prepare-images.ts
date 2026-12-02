/**
 * Připraví fotky pro web z roztříděných originálů ve složce foto/:
 *
 *   foto/box/1-otevreny.jpg, 3-zavreny.jpg, 4-otevreny-uvod.jpg (pro výřez na úvodní stránce)      (bílé pozadí se nahradí tmavým – scripts/box-backdrop.ts)
 *   foto/hraci/NN-<slug>/1-lahev.jpg, 2-etiketa.jpg      (NN = číslo dresu, slug = Product.slug)
 *   foto/galavecer/sampioni.jpg                          (šampioni s boxem na galavečeru 30. 11. 2026)
 *
 * Výstup do public/img/ (cesty používá DB – Product.imageUrl a galleryUrls):
 *   - .webp pro web (menší soubory, podporují všechny současné prohlížeče),
 *   - .jpg pro náhled při sdílení (Facebook, Messenger WebP spolehlivě nezobrazí).
 *
 *   public/img/box/otevreny.(webp|jpg), otevreny-vyrez.(png|webp) (výřez s průhledným pozadím pro úvod), zavreny.*, uvod-pozadi.* (světlá verze pro pozadí úvodu)
 *   public/img/hraci/<slug>-lahev.*, <slug>-etiketa.*
 *   public/img/galavecer/sampioni.*
 *
 * Spuštění: npm run images:prepare
 */
import path from "node:path";
import fs from "node:fs/promises";
import sharp from "sharp";
import { PLAYERS } from "../prisma/players";
import { boxOnBackdrop } from "./box-backdrop";
import { boxCutout } from "./box-cutout";

const ROOT = path.resolve(__dirname, "..");
const SRC = path.join(ROOT, "foto");
const OUT = path.join(ROOT, "public", "img");

/** Nejdelší strana výstupu – originály jsou menší, takže se jen nezvětšují. */
const MAX_SIDE = 1600;

async function convert(src: string, outBase: string, darkBackdrop = false) {
  const base = darkBackdrop ? sharp(await (await boxOnBackdrop(src)).png().toBuffer()) : sharp(src).rotate();
  const image = base.resize(MAX_SIDE, MAX_SIDE, { fit: "inside", withoutEnlargement: true });
  await image.clone().webp({ quality: 82, effort: 6 }).toFile(`${outBase}.webp`);
  await image.clone().jpeg({ quality: 85, mozjpeg: true }).toFile(`${outBase}.jpg`);
  const meta = await sharp(`${outBase}.webp`).metadata();
  const [webp, jpg] = await Promise.all([fs.stat(`${outBase}.webp`), fs.stat(`${outBase}.jpg`)]);
  console.log(
    `${path.relative(OUT, outBase).replace(/\\/g, "/")}  ${meta.width}×${meta.height}  webp ${Math.round(webp.size / 1024)} kB, jpg ${Math.round(jpg.size / 1024)} kB`,
  );
}

async function main() {
  await fs.mkdir(path.join(OUT, "box"), { recursive: true });
  await fs.mkdir(path.join(OUT, "hraci"), { recursive: true });
  await fs.mkdir(path.join(OUT, "galavecer"), { recursive: true });

  // Box: otevřený, 13 lahví vedle sebe, zavřený (pořadí v galerii)
  await convert(path.join(SRC, "box", "1-otevreny.jpg"), path.join(OUT, "box", "otevreny"), true);
  await convert(path.join(SRC, "box", "3-zavreny.jpg"), path.join(OUT, "box", "zavreny"), true);
  // Úvodní stránka: otevřený box vyříznutý podle obrysu, průhledné pozadí (PNG + WebP)
  const cut = await boxCutout(path.join(SRC, "box", "4-otevreny-uvod.jpg"));
  await fs.writeFile(path.join(OUT, "box", "otevreny-vyrez.png"), await sharp(cut).png({ compressionLevel: 9 }).toBuffer());
  await sharp(cut).webp({ quality: 85, alphaQuality: 100, effort: 6 }).toFile(path.join(OUT, "box", "otevreny-vyrez.webp"));
  console.log("box/otevreny-vyrez  png + webp (průhledné pozadí)");
  // Ztlumené pozadí úvodu na hlavní stránce – původní světlá fotka (tmavá by pod překryvem nebyla vidět)
  await convert(path.join(SRC, "box", "3-zavreny.jpg"), path.join(OUT, "box", "uvod-pozadi"));

  // Galavečer 30. 11. 2026: šampioni s boxem (úvodní stránka, sekce #vecer)
  await convert(path.join(SRC, "galavecer", "sampioni.jpg"), path.join(OUT, "galavecer", "sampioni"));

  // Hráči: nejdřív lahev, pak etiketa
  const dirs = await fs.readdir(path.join(SRC, "hraci"));
  for (const player of PLAYERS) {
    const dir = dirs.find((d) => d.endsWith(`-${player.slug}`));
    if (!dir) throw new Error(`Chybí fotky hráče ${player.slug} ve foto/hraci/`);
    await convert(path.join(SRC, "hraci", dir, "1-lahev.jpg"), path.join(OUT, "hraci", `${player.slug}-lahev`));
    await convert(path.join(SRC, "hraci", dir, "2-etiketa.jpg"), path.join(OUT, "hraci", `${player.slug}-etiketa`));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
