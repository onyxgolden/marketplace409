import { supabase } from "@/lib/supabase";

export class BusinessClaimRepository {
  async createClaim(payload: any) {
    // No .select() readback: business_claims reads are restricted to the
    // claimant's session email and the admin (20261221070000), and an
    // anonymous submission has no session to read its row back with.
    // INSERT ... RETURNING would fail RLS even though the insert itself
    // is allowed, so the submitted payload is the return value.
    const { error } = await supabase.from("business_claims").insert([payload]);

    if (error) throw error;
    return payload;
  }

  async getAllClaims() {
    const { data, error } = await supabase
      .from("business_claims")
      .select("*")
      .order("created_at", { ascending: false });

    if (error) throw error;
    return data;
  }

  async approveClaimRecord(claim: any) {
    const { error } = await supabase
      .from("business_claims")
      .update({
        status: "approved",
        claimed_at: new Date().toISOString(),
        claimed_by: claim.claimant_name,
      })
      .eq("id", claim.id);

    if (error) throw error;
  }

  async updateClaimedBusiness(businessId: string, businessUpdate: any) {
    const { error } = await supabase
      .from("businesses")
      .update(businessUpdate)
      .eq("id", businessId);

    if (error) throw error;
  }

  async approveClaim(claim: any, businessUpdate: any) {
    await this.approveClaimRecord(claim);
    await this.updateClaimedBusiness(claim.business_id, businessUpdate);
  }

  async rejectClaim(id: string) {
    const { error } = await supabase
      .from("business_claims")
      .update({ status: "rejected" })
      .eq("id", id);

    if (error) throw error;
  }
}
