import { User } from "lucide-react";
import { useRef, useState } from "react";
import { useFreshAvatar } from "../utils/avatars";
import { getAvatarGradient, getInitials, isPhoneLikeName } from "../utils";

interface AvatarProps {
  name: string;
  seed?: string;
  hue?: number | null;
  avatarUrl?: string | null;
  sizeClass?: string;
  textClass?: string;
  iconClass?: string;
  className?: string;
}

export function Avatar({
  name,
  seed,
  hue,
  avatarUrl,
  sizeClass = "h-11 w-11",
  textClass = "text-sm",
  iconClass = "h-5 w-5",
  className = "",
}: AvatarProps) {
  const box = useRef<HTMLDivElement>(null);
  const [failedUrl, setFailedUrl] = useState("");
  const url = useFreshAvatar(box, seed, avatarUrl?.trim() || "", failedUrl);
  const showImage = Boolean(url) && url !== failedUrl;
  const gradient = getAvatarGradient(seed || name, hue);
  const showUserIcon = !name.trim() || isPhoneLikeName(name);
  const initials = showUserIcon ? "" : getInitials(name);

  return (
    <div
      ref={box}
      className={`relative flex shrink-0 items-center justify-center overflow-hidden rounded-full font-semibold text-white shadow-sm ${sizeClass} ${textClass} ${className}`}
      style={{ background: gradient }}
    >
      {showImage ? (
        <img
          src={url}
          alt={name}
          loading="lazy"
          onError={() => setFailedUrl(url)}
          className="h-full w-full rounded-full object-cover"
        />
      ) : initials ? (
        <span>{initials}</span>
      ) : (
        <User className={iconClass} />
      )}
    </div>
  );
}
