/** Icons from the approved mockups. All decorative: the control that holds one carries the label. */
import type { ReactNode } from "react";

interface IconProps {
  size?: number;
}

function Stroke({ size = 20, children, view = 20, width = 1.6 }: IconProps & { children: ReactNode; view?: number; width?: number }) {
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      width={size}
      height={size}
      viewBox={`0 0 ${view} ${view}`}
      fill="none"
      stroke="currentColor"
      strokeWidth={width}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {children}
    </svg>
  );
}

export function LogoMark({ size = 28 }: IconProps) {
  return (
    <svg aria-hidden="true" focusable="false" width={size} height={size} viewBox="230 215 780 820">
      <path fill="#FB7133" d="M568 925 C542 969 510 975 458 956 C389 932 342 931 308 962 C295 974 284 991 281 1003 Q280 1010 286 1009 C292 1009 299 997 309 988 C344 956 390 966 444 987 C511 1016 555 1011 590 939 Z" />
      <path fill="#FB7133" d="M424 458 L720 251 Q749 231 773 256 L923 465 L692 613 Q668 628 644 611 Z" />
      <path fill="#FB7133" d="M411 469 L607 610 L482 752 L386 535 Q375 508 393 486 Q401 477 411 469 Z" />
      <path fill="#FB7133" d="M727 612 L931 477 L958 517 Q979 545 955 571 L811 723 Z" />
      <path fill="#DC521C" d="M490 766 L621 620 L646 640 Q668 654 690 639 L714 623 L799 735 L596 936 Q578 953 562 937 Z" />
    </svg>
  );
}

export const InboxIcon = (p: IconProps) => (
  <Stroke {...p}>
    <path d="M3 11.5 5 4h10l2 7.5V16H3z" />
    <path d="M3 11.5h4l1 2h4l1-2h4" />
  </Stroke>
);

export const SentIcon = (p: IconProps) => (
  <Stroke {...p}>
    <path d="M17 3 9 11" />
    <path d="M17 3 12 17l-3-6-6-3z" />
  </Stroke>
);

export const DraftsIcon = (p: IconProps) => (
  <Stroke {...p}>
    <path d="M2.5 5h12v6" />
    <path d="M2.5 5v9h7" />
    <path d="m2.5 6 6 4.5 6-4.5" />
    <circle cx="15" cy="14.5" r="3.5" />
    <path d="m13.6 14.6 1 1 1.9-2" />
  </Stroke>
);

export const TemplatesIcon = (p: IconProps) => (
  <Stroke {...p}>
    <rect x="3" y="3" width="14" height="14" rx="2" />
    <path d="M3 8h14M8 8v9" />
  </Stroke>
);

export const AgentsIcon = (p: IconProps) => (
  <Stroke {...p}>
    <rect x="4" y="7" width="12" height="9" rx="2" />
    <path d="M10 7V4M8 11v1.5M12 11v1.5" />
    <circle cx="10" cy="3.5" r=".6" />
  </Stroke>
);

export const ProjectsIcon = (p: IconProps) => (
  <Stroke {...p}>
    <path d="m10 2.5 7 3.5-7 3.5L3 6z" />
    <path d="m3 10 7 3.5 7-3.5" />
    <path d="m3 14 7 3.5 7-3.5" />
  </Stroke>
);

export const BackIcon = ({ size = 14 }: IconProps) => (
  <Stroke size={size} view={14}>
    <path d="M8.5 2.5 4 7l4.5 4.5" />
  </Stroke>
);

export const CloseIcon = ({ size = 12 }: IconProps) => (
  <Stroke size={size} view={14}>
    <path d="m2 2 10 10M12 2 2 12" />
  </Stroke>
);

export const SearchIcon = ({ size = 14 }: IconProps) => (
  <Stroke size={size} view={14}>
    <circle cx="6" cy="6" r="4.2" />
    <path d="m9.2 9.2 3.3 3.3" />
  </Stroke>
);

export const ChevronRightIcon = ({ size = 12 }: IconProps) => (
  <Stroke size={size} view={12}>
    <path d="m4.5 2.5 3.5 3.5-3.5 3.5" />
  </Stroke>
);

export const ChevronDownIcon = ({ size = 12 }: IconProps) => (
  <Stroke size={size} view={12}>
    <path d="m2.5 4.5 3.5 3.5 3.5-3.5" />
  </Stroke>
);

export const FileIcon = ({ size = 14 }: IconProps) => (
  <Stroke size={size} view={14} width={1.5}>
    <path d="M3 1.5h5l3 3v8H3z" />
    <path d="M8 1.5v3h3" />
  </Stroke>
);

export function MoreIcon({ size = 18 }: IconProps) {
  return (
    <svg aria-hidden="true" focusable="false" width={size} height={size} viewBox="0 0 18 18" fill="currentColor">
      <circle cx="3.5" cy="9" r="1.6" />
      <circle cx="9" cy="9" r="1.6" />
      <circle cx="14.5" cy="9" r="1.6" />
    </svg>
  );
}

/** Enlarge: arrows to the corners. */
export const ExpandIcon = ({ size = 14 }: IconProps) => (
  <Stroke size={size} view={14} width={1.5}>
    <path d="M8.5 1.5h4v4M12.5 1.5 8 6M5.5 12.5h-4v-4M1.5 12.5 6 8" />
  </Stroke>
);

/** Shrink: arrows to the middle. */
export const ShrinkIcon = ({ size = 14 }: IconProps) => (
  <Stroke size={size} view={14} width={1.5}>
    <path d="M12.5 5.5h-4v-4M8.5 5.5l4-4M1.5 8.5h4v4M5.5 8.5l-4 4" />
  </Stroke>
);
