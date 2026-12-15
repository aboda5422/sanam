import { Loader2, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useReorder } from "@/hooks/useReorder";
import { useLanguage } from "@/contexts/LanguageContext";

type ReorderButtonProps = {
  orderId: string;
  size?: "sm" | "default";
  variant?: "default" | "outline" | "secondary" | "ghost";
  className?: string;
};

/** «إعادة الطلب» — shown for delivered orders. */
const ReorderButton = ({ orderId, size = "sm", variant = "outline", className }: ReorderButtonProps) => {
  const { t } = useLanguage();
  const { reorder, pendingOrderId } = useReorder();
  const busy = pendingOrderId === orderId;
  return (
    <Button
      type="button"
      size={size}
      variant={variant}
      className={className}
      disabled={busy}
      onClick={(e) => {
        e.stopPropagation();
        void reorder(orderId);
      }}
    >
      {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <RotateCcw className="h-4 w-4" />}
      {t("إعادة الطلب", "Reorder")}
    </Button>
  );
};

export default ReorderButton;
