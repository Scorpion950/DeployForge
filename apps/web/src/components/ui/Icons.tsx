import type { SVGProps } from 'react';

type IconProps = SVGProps<SVGSVGElement>;

function BaseIcon({ className = 'h-4 w-4', children, ...props }: IconProps) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={`shrink-0 ${className}`}
      {...props}
    >
      {children}
    </svg>
  );
}

export function ProjectsIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <rect x="3" y="3.5" width="6" height="6" rx="1.2" />
      <rect x="11" y="3.5" width="6" height="6" rx="1.2" />
      <rect x="3" y="11.5" width="6" height="5" rx="1.2" />
      <rect x="11" y="11.5" width="6" height="5" rx="1.2" />
    </BaseIcon>
  );
}

export function SidebarChevronIcon({
  collapsed = false,
  className = 'h-4 w-4',
  ...props
}: IconProps & { collapsed?: boolean }) {
  return (
    <BaseIcon
      className={`${className} df-transform-200 ${
        collapsed ? 'rotate-180' : 'rotate-0'
      }`}
      {...props}
    >
      <rect x="3" y="3.5" width="14" height="13" rx="2" />
      <path d="M8 3.5v13" />
      <path d="M13.5 8l-2 2 2 2" />
    </BaseIcon>
  );
}

export function PlusIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M10 4.5v11M4.5 10h11" />
    </BaseIcon>
  );
}

export function MenuIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M3.5 5.5h13M3.5 10h13M3.5 14.5h13" />
    </BaseIcon>
  );
}

export function CloseIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M5 5l10 10M15 5L5 15" />
    </BaseIcon>
  );
}

export function UserIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <circle cx="10" cy="7" r="3" />
      <path d="M4.5 16a5.5 5.5 0 0111 0" />
    </BaseIcon>
  );
}

export function HomeIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M3.5 9.2L10 4l6.5 5.2" />
      <path d="M5.5 8.5V16h9V8.5" />
    </BaseIcon>
  );
}

export function SignOutIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M12.5 5.5V4a1 1 0 00-1-1h-6a1 1 0 00-1 1v12a1 1 0 001 1h6a1 1 0 001-1v-1.5" />
      <path d="M9 10h7.5M14 7.5L16.5 10 14 12.5" />
    </BaseIcon>
  );
}

export function MoreVerticalIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <circle cx="10" cy="4.5" r="1.1" fill="currentColor" stroke="none" />
      <circle cx="10" cy="10" r="1.1" fill="currentColor" stroke="none" />
      <circle cx="10" cy="15.5" r="1.1" fill="currentColor" stroke="none" />
    </BaseIcon>
  );
}

export function ExternalLinkIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M11 4h5v5" />
      <path d="M16 4l-7 7" />
      <path d="M14 11.5v4a1 1 0 01-1 1H5a1 1 0 01-1-1v-8a1 1 0 011-1h4" />
    </BaseIcon>
  );
}

export function SearchIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <circle cx="9" cy="9" r="5" />
      <path d="M13 13l3.5 3.5" />
    </BaseIcon>
  );
}

export function CopyIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <rect x="7" y="7" width="9" height="9" rx="1.5" />
      <path d="M5 13H4.5A1.5 1.5 0 013 11.5v-7A1.5 1.5 0 014.5 3h7A1.5 1.5 0 0113 4.5V5" />
    </BaseIcon>
  );
}

export function CheckIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M4.5 10.5l3.5 3.5 7.5-8" />
    </BaseIcon>
  );
}

export function ChevronDownIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M5.5 7.75L10 12.25l4.5-4.5" />
    </BaseIcon>
  );
}

export function ActivityIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M2.5 10h3l2-5 4 10 2.5-5h3.5" />
    </BaseIcon>
  );
}

export function BellIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M15 13.5H5l1.2-1.8V8.5a3.8 3.8 0 017.6 0v3.2l1.2 1.8z" />
      <path d="M8.5 15.8a1.6 1.6 0 003 0" />
    </BaseIcon>
  );
}

export function ShieldIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M10 3l6 2.5v4.8c0 3.4-2.5 6.1-6 7.2-3.5-1.1-6-3.8-6-7.2V5.5L10 3z" />
      <path d="M7.5 10.2l1.7 1.7 3.3-3.5" />
    </BaseIcon>
  );
}
