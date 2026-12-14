import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import AdminLayout from "@/components/admin/AdminLayout";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { toast } from "sonner";
import { Loader2, PackageCheck, RefreshCcw, UserPlus } from "lucide-react";
import { useAdminAuth } from "@/hooks/useAdminAuth";
import { applyBranchFilter } from "@/lib/branch-scope";
type PreparerRow = {
  user_id: string;
  full_name: string | null;
  phone: string | null;
  branch_id: string | null;
  status: string | null;
  last_seen_at: string | null;
  created_at: string | null;
};

const AdminPreparersPage = () => {
  const { scopedBranchIds, branches, filterBranchId, isSuperAdmin } = useAdminAuth();
  const queryClient = useQueryClient();
  const [staff, setStaff] = useState({
    full_name: "",
    username: "",
    password: "",
    branch_id: filterBranchId || "",
    phone: "",
  });

  const { data: preparers, isLoading } = useQuery({
    queryKey: ["admin-order-preparers", scopedBranchIds],
    queryFn: async () => {
      let q = supabase
        .from("order_preparers" as any)
        .select("user_id, full_name, phone, branch_id, status, last_seen_at, created_at")
        .order("created_at", { ascending: false });
      q = applyBranchFilter(q as any, scopedBranchIds);
      const { data, error } = await q;
      if (error) throw error;
      return (data || []) as PreparerRow[];
    },
  });

  const preparerIds = (preparers || []).map((p) => p.user_id);
  const { data: stats } = useQuery({
    queryKey: ["admin-preparer-stats", preparerIds],
    enabled: preparerIds.length > 0,
    queryFn: async () => {
      // Metrics from orders that have preparer linkage / preparing timestamps when available
      let q = supabase
        .from("orders")
        .select("id, status, created_at, prep_started_at, prep_completed_at, on_the_way_at, delivered_at, branch_id, preparer_id")
        .not("preparer_id", "is", null)
        .in("preparer_id", preparerIds)
        .order("created_at", { ascending: false })
        .limit(800);
      q = applyBranchFilter(q, scopedBranchIds);
      const { data, error } = await q;
      if (error) {
        console.warn("preparer stats", error.message);
        return {} as Record<string, { total: number; delivered: number; cancelled: number; avgPrepMin: number | null }>;
      }
      const map: Record<string, { total: number; delivered: number; cancelled: number; prepSum: number; prepN: number }> = {};
      for (const o of data || []) {
        const pid = (o as any).preparer_id as string;
        if (!pid) continue;
        if (!map[pid]) map[pid] = { total: 0, delivered: 0, cancelled: 0, prepSum: 0, prepN: 0 };
        map[pid].total += 1;
        if (o.status === "delivered") map[pid].delivered += 1;
        if (o.status === "cancelled") map[pid].cancelled += 1;
        const start = (o as any).prep_started_at || o.created_at;
        const end = (o as any).prep_completed_at || (o as any).on_the_way_at || (o as any).delivered_at;
        if (start && end) {
          const mins = (new Date(end).getTime() - new Date(start).getTime()) / 60000;
          if (mins >= 0 && mins < 24 * 60) {
            map[pid].prepSum += mins;
            map[pid].prepN += 1;
          }
        }
      }
      const out: Record<string, { total: number; delivered: number; cancelled: number; avgPrepMin: number | null }> = {};
      for (const [id, s] of Object.entries(map)) {
        out[id] = {
          total: s.total,
          delivered: s.delivered,
          cancelled: s.cancelled,
          avgPrepMin: s.prepN ? Math.round((s.prepSum / s.prepN) * 10) / 10 : null,
        };
      }
      return out;
    },
  });

  const branchName = (id: string | null) =>
    (branches || []).find((b: any) => b.id === id)?.name || "—";

  const createMutation = useMutation({
    mutationFn: async () => {
      if (!staff.full_name.trim() || !staff.username.trim() || staff.password.length < 6 || !staff.branch_id) {
        throw new Error("أكمل الاسم واسم المستخدم وكلمة المرور (6+) والفرع");
      }
      const { error } = await supabase.rpc("create_order_preparer" as any, {
        p_full_name: staff.full_name.trim(),
        p_username: staff.username.trim(),
        p_password: staff.password,
        p_branch_id: staff.branch_id,
        p_phone: staff.phone.trim() || null,
      });
      if (error) throw error;
    },
    onSuccess: () => {
      toast.success("تم إنشاء محضّر الطلبات");
      setStaff({ full_name: "", username: "", password: "", branch_id: filterBranchId || "", phone: "" });
      queryClient.invalidateQueries({ queryKey: ["admin-order-preparers"] });
    },
    onError: (e: any) => toast.error(e?.message || "تعذر الإنشاء"),
  });

  const toggleStatus = useMutation({
    mutationFn: async ({ userId, active }: { userId: string; active: boolean }) => {
      const { error } = await supabase
        .from("order_preparers" as any)
        .update({ status: active ? "active" : "inactive", updated_at: new Date().toISOString() })
        .eq("user_id", userId);
      if (error) throw error;
    },
    onSuccess: () => {
      toast.success("تم تحديث حالة المحضّر");
      queryClient.invalidateQueries({ queryKey: ["admin-order-preparers"] });
    },
    onError: (e: any) => toast.error(e?.message || "تعذر التحديث"),
  });

  const assignableBranches = useMemo(() => {
    if (isSuperAdmin || !scopedBranchIds?.length) return branches || [];
    return (branches || []).filter((b: any) => scopedBranchIds.includes(b.id));
  }, [branches, isSuperAdmin, scopedBranchIds]);

  const totals = useMemo(() => {
    const rows = Object.values(stats || {});
    return {
      orders: rows.reduce((s, r) => s + r.total, 0),
      delivered: rows.reduce((s, r) => s + r.delivered, 0),
      cancelled: rows.reduce((s, r) => s + r.cancelled, 0),
    };
  }, [stats]);

  return (
    <AdminLayout title="مجهزو الطلبات">
      <div className="space-y-6" dir="rtl">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div>
            <h1 className="font-heading text-xl font-bold flex items-center gap-2">
              <PackageCheck className="h-5 w-5 text-primary" />
              إدارة مجهزي الطلبات
            </h1>
            <p className="text-sm text-muted-foreground mt-1">
              عرض الحسابات، تعطيلها، ومتابعة مؤشرات التجهيز من بيانات الطلبات
            </p>
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={() => queryClient.invalidateQueries({ queryKey: ["admin-order-preparers"] })}
          >
            <RefreshCcw className="h-4 w-4 ml-1" />
            تحديث
          </Button>
        </div>

        <div className="grid gap-3 sm:grid-cols-3">
          <Card>
            <CardContent className="p-4">
              <p className="text-xs text-muted-foreground">طلبات مرتبطة بمحضّر</p>
              <p className="text-2xl font-bold">{totals.orders}</p>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="p-4">
              <p className="text-xs text-muted-foreground">تم التوصيل</p>
              <p className="text-2xl font-bold text-green-700">{totals.delivered}</p>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="p-4">
              <p className="text-xs text-muted-foreground">ملغاة</p>
              <p className="text-2xl font-bold text-red-700">{totals.cancelled}</p>
            </CardContent>
          </Card>
        </div>

        <Card>
          <CardHeader>
            <CardTitle className="text-base flex items-center gap-2">
              <UserPlus className="h-4 w-4" />
              إنشاء محضّر جديد
            </CardTitle>
          </CardHeader>
          <CardContent className="grid gap-3 sm:grid-cols-2">
            <div>
              <Label>الاسم</Label>
              <Input value={staff.full_name} onChange={(e) => setStaff({ ...staff, full_name: e.target.value })} />
            </div>
            <div>
              <Label>اسم المستخدم</Label>
              <Input dir="ltr" value={staff.username} onChange={(e) => setStaff({ ...staff, username: e.target.value })} />
            </div>
            <div>
              <Label>كلمة المرور</Label>
              <Input dir="ltr" type="password" value={staff.password} onChange={(e) => setStaff({ ...staff, password: e.target.value })} />
            </div>
            <div>
              <Label>الفرع</Label>
              <select
                className="w-full h-10 rounded-md border px-3 text-sm bg-background"
                value={staff.branch_id}
                onChange={(e) => setStaff({ ...staff, branch_id: e.target.value })}
              >
                <option value="">اختر الفرع</option>
                {assignableBranches.map((b: any) => (
                  <option key={b.id} value={b.id}>{b.name}</option>
                ))}
              </select>
            </div>
            <div className="sm:col-span-2">
              <Button disabled={createMutation.isPending} onClick={() => createMutation.mutate()}>
                {createMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin ml-1" /> : null}
                إنشاء الحساب
              </Button>
            </div>
          </CardContent>
        </Card>

        {isLoading ? (
          <div className="flex justify-center py-12"><Loader2 className="h-8 w-8 animate-spin text-primary" /></div>
        ) : !preparers?.length ? (
          <Card><CardContent className="p-8 text-center text-muted-foreground">لا يوجد محضّرون بعد</CardContent></Card>
        ) : (
          <div className="rounded-xl border overflow-hidden bg-card">
            <div className="grid grid-cols-[1.2fr_1fr_0.8fr_0.7fr_0.7fr_0.7fr_auto] gap-2 px-4 py-2 text-xs text-muted-foreground bg-muted/40 border-b">
              <span>الاسم</span>
              <span>الفرع</span>
              <span>الحالة</span>
              <span>طلبات</span>
              <span>توصيل</span>
              <span>متوسط التجهيز</span>
              <span />
            </div>
            <div className="divide-y">
              {preparers.map((p) => {
                const s = stats?.[p.user_id];
                const active = (p.status || "active") === "active";
                return (
                  <div key={p.user_id} className="grid grid-cols-[1.2fr_1fr_0.8fr_0.7fr_0.7fr_0.7fr_auto] gap-2 px-4 py-3 items-center text-sm">
                    <div className="min-w-0">
                      <p className="font-semibold truncate">{p.full_name || "—"}</p>
                      <p className="text-[11px] text-muted-foreground truncate" dir="ltr">
                        {p.phone || "—"}
                      </p>
                    </div>
                    <span className="truncate text-muted-foreground">{branchName(p.branch_id)}</span>
                    <Badge variant={active ? "default" : "secondary"}>{active ? "نشط" : "معطّل"}</Badge>
                    <span>{s?.total ?? "—"}</span>
                    <span>{s?.delivered ?? "—"}</span>
                    <span>{s?.avgPrepMin != null ? `${s.avgPrepMin} د` : "—"}</span>
                    <Switch
                      checked={active}
                      onCheckedChange={(v) => toggleStatus.mutate({ userId: p.user_id, active: v })}
                    />
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </AdminLayout>
  );
};

export default AdminPreparersPage;
