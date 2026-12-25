import { useState, type ComponentProps } from "react";
import { isGuestArtwork, useGuestArtwork } from "../utils/guestArtwork.ts";
import {
  imageSizes,
  originalImage,
  preferredImage,
  type ImageSize,
} from "../../../lib/imageSizes.ts";

type ImageProps = ComponentProps<"img">;

type ArtworkImageProps = ImageProps & {
  src: string;
  thumbnail?: boolean;
  sizes?: string;
  loading?: ImageProps["loading"];
  decoding?: ImageProps["decoding"];
};

type ThumbnailImageProps = ImageProps & {
  src: string;
  variants: readonly ImageSize[];
  sizes: string;
  loading: ImageProps["loading"];
};

function ThumbnailImage({ src, variants, sizes, loading, onError, ...props }: ThumbnailImageProps) {
  const [previewFailed, setPreviewFailed] = useState(false);
  const preview = variants[0]?.url ?? src;
  const original = originalImage(src);

  const previewSizes = loading === "lazy" ? `auto, ${sizes}` : sizes;

  return (
    <img
      {...props}
      src={previewFailed ? original : preview}
      srcSet={
        previewFailed
          ? undefined
          : variants.map((variant) => `${variant.url} ${variant.width}w`).join(", ")
      }
      sizes={previewFailed ? undefined : previewSizes}
      loading={loading}
      onError={(event) => {
        if (!previewFailed && event.currentTarget.currentSrc !== original) {
          setPreviewFailed(true);
          return;
        }
        onError?.(event);
      }}
    />
  );
}

function DirectImage({ src, onError, ...props }: ImageProps & { src: string }) {
  const [fallbackUsed, setFallbackUsed] = useState(false);
  const preferred = preferredImage(src);
  const original = originalImage(src);
  const currentSrc = fallbackUsed ? original : preferred;

  return (
    <img
      {...props}
      src={currentSrc}
      onError={(event) => {
        if (!fallbackUsed && original !== preferred) {
          setFallbackUsed(true);
          return;
        }
        onError?.(event);
      }}
    />
  );
}

function GuestImage({ src, thumbnail, ...props }: ArtworkImageProps) {
  const [visible, setVisible] = useState(
    props.loading === "eager" || typeof IntersectionObserver === "undefined",
  );
  const { src: image, isError } = useGuestArtwork(src, visible);
  if (image) return <ArtworkImage {...props} thumbnail={thumbnail} src={image} />;
  return (
    <img
      {...props}
      alt=""
      style={{ ...props.style, visibility: "hidden" }}
      srcSet={undefined}
      src={isError ? "data:," : undefined}
      ref={(node) => {
        if (!node || visible) return;
        const observer = new IntersectionObserver((entries) => {
          if (entries.some((entry) => entry.isIntersecting)) setVisible(true);
        });
        observer.observe(node);
        return () => observer.disconnect();
      }}
    />
  );
}

export default function ArtworkImage({
  src,
  thumbnail = true,
  sizes = "200px",
  loading = "lazy",
  decoding = "async",
  referrerPolicy = "no-referrer",
  ...props
}: ArtworkImageProps) {
  if (import.meta.env.VITE_HOSTED && isGuestArtwork(src)) {
    return (
      <GuestImage
        key={src}
        {...props}
        src={src}
        thumbnail={thumbnail}
        sizes={sizes}
        loading={loading}
        decoding={decoding}
        referrerPolicy={referrerPolicy}
      />
    );
  }
  const variants = thumbnail ? imageSizes(src) : [];
  if (variants.length) {
    return (
      <ThumbnailImage
        key={src}
        {...props}
        src={src}
        variants={variants}
        sizes={sizes}
        loading={loading}
        decoding={decoding}
        referrerPolicy={referrerPolicy}
      />
    );
  }

  return (
    <DirectImage
      key={src}
      {...props}
      src={src}
      sizes={props.srcSet ? sizes : undefined}
      loading={loading}
      decoding={decoding}
      referrerPolicy={referrerPolicy}
    />
  );
}
