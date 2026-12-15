import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Separator } from "@/components/ui/separator";
import { Loader2, Save, ShieldCheck, Send } from "lucide-react";
import { toast } from "sonner";
import {
  EMPTY_PIXEL_SETTINGS,
  TRACKING_PIXELS_SETTINGS_KEY,
  parsePixelSettings,
  resetPixelSettingsCache,
  type TrackingPixelSettings,
} from "@/lib/tracking-pixels";
import {
  ABANDONED_CART_SETTINGS_KEY,
  DEFAULT_ABANDONED_CART_SETTINGS,
  parseAbandonedCartSettings,
  type AbandonedCartSettings,
} from "@/lib/abandoned-cart";

function useStoreSetting<T>(key: string, parse: (raw: unknown) => T) {
  const queryClient = useQueryClient();
  const { data, isLoading } = useQuery({
    queryKey: ["store-settings", key],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("store_settings")
        .select("value")
        .eq("key", key)
        .maybeSingle();
      if (error) throw error;
      return parse(data?.value);
    },
  });
  const mutation = useMutation({
    mutationFn: async (value: T) => {
      const { error } = await supabase
        .from("store_settings")
        .upsert({ key, value: value as any, updated_at: new Date().toISOString() }, { onConflict: "key" });
      if (error) throw error;
      return value;
    },
    onSuccess: (value) => {
      queryClient.setQueryData(["store-settings", key], value);
      toast.success("تم الحفظ");
    },
    onError: (e: Error) => toast.error(e.message || "تعذر الحفظ"),
  });
  return { data, isLoading, save: mutation.mutate, saving: mutation.isPending };
}

/** Pixel ids + abandoned-cart nudges. Both are marketing, so both respect PDPL consent. */
const MarketingMeasurementSection = () => {
  const pixels = useStoreSetting<TrackingPixelSettings>(TRACKING_PIXELS_SETTINGS_KEY, parsePixelSettings);
  const carts = useStoreSetting<AbandonedCartSettings>(
    ABANDONED_CART_SETTINGS_KEY,
    parseAbandonedCartSettings,
  );
  const [pixelForm, setPixelForm] = useState<TrackingPixelSettings | null>(null);
  const [cartForm, setCartForm] = useState<AbandonedCartSettings | null>(null);
  const [dryRun, setDryRun] = useState<{ candidates: number; queued: number } | null>(null);

  const p = pixelForm ?? pixels.data ?? EMPTY_PIXEL_SETTINGS;
  const c = cartForm ?? carts.data ?? DEFAULT_ABANDONED_CART_SETTINGS;

  const remindersQuery = useQuery({
    queryKey: ["abandoned-cart-reminders-recent"],
    queryFn: async () => {
      const { data, error } = await (supabase as any)
        .from("abandoned_cart_reminders")
        .select("id, recipient_email, status, cart_total, items_count, created_at")
        .order("created_at", { ascending: false })
        .limit(20);
      if (error) throw error;
      return (data || []) as {
        id: string;
        recipient_email: string;
        status: string;
        cart_total: number;
        items_count: number;
        created_at: string;
      }[];
    },
  });

  const preview = useMutation({
    mutationFn: async () => {
      const { data, error } = await (supabase as any).rpc("send_abandoned_cart_reminders", {
        p_dry_run: true,
        p_limit: null,
      });
      if (error) throw error;
      return data as { candidates?: number; queued?: number };
    },
    onSuccess: (res) => {
      setDryRun({ candidates: Number(res?.candidates || 0), queued: Number(res?.queued || 0) });
      toast.success(`سلات مؤهلة للتذكير: ${Number(res?.candidates || 0)}`);
    },
    onError: (e: Error) => toast.error(e.message || "تعذر الفحص"),
  });

  const runNow = useMutation({
    mutationFn: async () => {
      const { data, error } = await (supabase as any).rpc("send_abandoned_cart_reminders", {
        p_dry_run: false,
        p_limit: null,
      });
      if (error) throw error;
      return data as { candidates?: number; queued?: number; code?: string };
    },
    onSuccess: (res) => {
      if (res?.code === "disabled") {
        toast.error("فعّل تذكير السلات المتروكة أولاً");
        return;
      }
      toast.success(`تم إرسال ${Number(res?.queued || 0)} تذكير`);
      void remindersQuery.refetch();
    },
    onError: (e: Error) => toast.error(e.message || "تعذر الإرسال"),
  });

  if (pixels.isLoading || carts.isLoading) {
    return <Loader2 className="h-6 w-6 animate-spin mx-auto" />;
  }

  return (
    <div className="space-y-5">
      <div className="flex items-start gap-2 rounded-lg border bg-muted/30 p-3">
        <ShieldCheck className="h-4 w-4 mt-0.5 text-primary shrink-0" />
        <p className="text-xs text-muted-foreground leading-relaxed">
          لا تُحمَّل أكواد البكسل ولا يُرسل أي تذكير تسويقي إلا للعملاء الذين وافقوا صراحةً على الرسائل
          التسويقية (نظام حماية البيانات الشخصية). العميل الذي رفض أو لم يختر بعد لا يُحمَّل له أي كود تتبع.
        </p>
      </div>

      <div className="space-y-3">
        <div className="flex items-center justify-between gap-4">
          <div>
            <p className="text-sm font-medium">تفعيل أكواد التتبع</p>
            <p className="text-xs text-muted-foreground">إيقافها يوقف جميع البكسلات وGA على المتجر</p>
          </div>
          <Switch
            checked={!!p.is_enabled}
            onCheckedChange={(v) => setPixelForm({ ...p, is_enabled: v })}
          />
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label>Meta Pixel ID</Label>
            <Input
              value={p.meta_pixel_id}
              onChange={(e) => setPixelForm({ ...p, meta_pixel_id: e.target.value })}
              placeholder="1234567890"
              dir="ltr"
            />
          </div>
          <div className="space-y-1.5">
            <Label>TikTok Pixel ID</Label>
            <Input
              value={p.tiktok_pixel_id}
              onChange={(e) => setPixelForm({ ...p, tiktok_pixel_id: e.target.value })}
              placeholder="CXXXXXXXXXXXXXXXXXXX"
              dir="ltr"
            />
          </div>
          <div className="space-y-1.5">
            <Label>Snapchat Pixel ID</Label>
            <Input
              value={p.snapchat_pixel_id}
              onChange={(e) => setPixelForm({ ...p, snapchat_pixel_id: e.target.value })}
              placeholder="00000000-0000-0000-0000-000000000000"
              dir="ltr"
            />
          </div>
          <div className="space-y-1.5">
            <Label>Google Analytics (GA4)</Label>
            <Input
              value={p.ga_measurement_id}
              onChange={(e) => setPixelForm({ ...p, ga_measurement_id: e.target.value })}
              placeholder="G-XXXXXXXXXX"
              dir="ltr"
            />
          </div>
        </div>

        <p className="text-[11px] text-muted-foreground">
          الأحداث المُرسلة: ‏page_view، ‏add_to_cart، ‏begin_checkout، ‏purchase.
        </p>

        <Button
          onClick={() => {
            pixels.save(p);
            resetPixelSettingsCache();
          }}
          disabled={pixels.saving}
        >
          {pixels.saving ? <Loader2 className="h-4 w-4 animate-spin ml-2" /> : <Save className="h-4 w-4 ml-2" />}
          حفظ أكواد التتبع
        </Button>
      </div>

      <Separator />

      <div className="space-y-3">
        <div className="flex items-center justify-between gap-4">
          <div>
            <p className="text-sm font-medium">تذكير السلات المتروكة</p>
            <p className="text-xs text-muted-foreground">
              رسالة بريد واحدة لكل سلة، للعملاء الموافقين على التسويق فقط
            </p>
          </div>
          <Switch
            checked={!!c.is_enabled}
            onCheckedChange={(v) => setCartForm({ ...c, is_enabled: v })}
          />
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label>بعد كم دقيقة من ترك السلة</Label>
            <Input
              type="number"
              min={5}
              value={c.delay_minutes}
              onChange={(e) => setCartForm({ ...c, delay_minutes: Number(e.target.value) || 0 })}
              dir="ltr"
            />
          </div>
          <div className="space-y-1.5">
            <Label>حتى عمر (ساعات)</Label>
            <Input
              type="number"
              min={1}
              value={c.window_hours}
              onChange={(e) => setCartForm({ ...c, window_hours: Number(e.target.value) || 0 })}
              dir="ltr"
            />
          </div>
          <div className="space-y-1.5">
            <Label>أقصى عدد رسائل بكل تشغيل</Label>
            <Input
              type="number"
              min={1}
              value={c.max_per_run}
              onChange={(e) => setCartForm({ ...c, max_per_run: Number(e.target.value) || 0 })}
              dir="ltr"
            />
          </div>
          <div className="space-y-1.5">
            <Label>أقل قيمة سلة (ر.س)</Label>
            <Input
              type="number"
              min={0}
              step={0.5}
              value={c.min_cart_total}
              onChange={(e) => setCartForm({ ...c, min_cart_total: Number(e.target.value) || 0 })}
              dir="ltr"
            />
          </div>
          <div className="space-y-1.5">
            <Label>فترة تهدئة للعميل (أيام)</Label>
            <Input
              type="number"
              min={0}
              value={c.cooldown_days}
              onChange={(e) => setCartForm({ ...c, cooldown_days: Number(e.target.value) || 0 })}
              dir="ltr"
            />
          </div>
        </div>

        <div className="flex flex-wrap gap-2">
          <Button onClick={() => carts.save(c)} disabled={carts.saving}>
            {carts.saving ? <Loader2 className="h-4 w-4 animate-spin ml-2" /> : <Save className="h-4 w-4 ml-2" />}
            حفظ إعدادات التذكير
          </Button>
          <Button variant="secondary" onClick={() => preview.mutate()} disabled={preview.isPending}>
            {preview.isPending ? <Loader2 className="h-4 w-4 animate-spin ml-2" /> : null}
            فحص المؤهلين (بدون إرسال)
          </Button>
          <Button variant="outline" onClick={() => runNow.mutate()} disabled={runNow.isPending || !c.is_enabled}>
            {runNow.isPending ? <Loader2 className="h-4 w-4 animate-spin ml-2" /> : <Send className="h-4 w-4 ml-2" />}
            إرسال الآن
          </Button>
        </div>

        {dryRun && (
          <p className="text-xs text-muted-foreground">
            سلات مؤهلة الآن: <strong>{dryRun.candidates}</strong> — لم يُرسل شيء في وضع الفحص.
          </p>
        )}
        <p className="text-[11px] text-muted-foreground">
          يعمل تلقائياً كل ساعة (الدقيقة 15) عبر مهمة مجدولة في قاعدة البيانات.
        </p>

        {(remindersQuery.data || []).length > 0 && (
          <div className="overflow-x-auto rounded-lg border">
            <table className="w-full text-sm">
              <thead className="bg-muted/50 text-muted-foreground">
                <tr>
                  <th className="p-2 text-start font-medium">الوقت</th>
                  <th className="p-2 text-start font-medium">البريد</th>
                  <th className="p-2 text-start font-medium">القيمة</th>
                  <th className="p-2 text-start font-medium">العناصر</th>
                  <th className="p-2 text-start font-medium">الحالة</th>
                </tr>
              </thead>
              <tbody>
                {(remindersQuery.data || []).map((row) => (
                  <tr key={row.id} className="border-t">
                    <td className="p-2 whitespace-nowrap" dir="ltr">
                      {new Date(row.created_at).toLocaleString("en-GB")}
                    </td>
                    <td className="p-2" dir="ltr">
                      {row.recipient_email}
                    </td>
                    <td className="p-2" dir="ltr">
                      {Number(row.cart_total).toFixed(2)}
                    </td>
                    <td className="p-2" dir="ltr">
                      {row.items_count}
                    </td>
                    <td className="p-2">{row.status === "queued" ? "تم الإرسال" : row.status}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};

export default MarketingMeasurementSection;
