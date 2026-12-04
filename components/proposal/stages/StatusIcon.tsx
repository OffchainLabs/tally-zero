"use client";

import { memo } from "react";

import type { StageStatus } from "@/types/proposal-stage";
import {
  CheckCircledIcon,
  CircleIcon,
  CrossCircledIcon,
  DotsHorizontalIcon,
} from "@radix-ui/react-icons";
import { AlertCircle } from "lucide-react";

export interface StatusIconProps {
  status: StageStatus;
}

export const StatusIcon = memo(function StatusIcon({
  status,
}: StatusIconProps) {
  switch (status) {
    case "COMPLETED":
      return <CheckCircledIcon className="h-5 w-5 text-green-500" />;
    case "PENDING":
      return (
        <DotsHorizontalIcon className="h-5 w-5 text-yellow-500 animate-pulse" />
      );
    case "READY":
      return <AlertCircle className="h-5 w-5 text-blue-500" />;
    case "FAILED":
      return <CrossCircledIcon className="h-5 w-5 text-red-500" />;
    case "CANCELED":
      return <CrossCircledIcon className="h-5 w-5 text-muted-foreground" />;
    case "NOT_STARTED":
    default:
      return <CircleIcon className="h-5 w-5 text-muted-foreground" />;
  }
});
