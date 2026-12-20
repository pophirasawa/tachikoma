import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export const DAWN_SPRING = {
  type: "spring" as const,
  stiffness: 440,
  damping: 30,
  mass: 0.8,
};

export const DAWN_SNAPPY = {
  type: "spring" as const,
  stiffness: 560,
  damping: 34,
};

export const DAWN_SHEET_SPRING = {
  type: "spring" as const,
  stiffness: 380,
  damping: 34,
  mass: 0.9,
};
