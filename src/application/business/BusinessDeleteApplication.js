export class BusinessDeleteApplication {
  constructor({ supabase } = {}) {
    this.supabase = supabase;
  }

  async deleteBusiness({ businessId }) {
    const { data, error } = await this.supabase
      .from("businesses")
      .delete()
      .eq("id", businessId)
      .select("id");

    if (error) {
      return {
        ok: false,
        message: error.message || "Error deleting business",
        error,
      };
    }

    if (!data?.length) {
      return {
        ok: false,
        message:
          "That business wasn't deleted. You may not have permission, or it no longer exists.",
      };
    }

    return {
      ok: true,
      reload: true,
      message: "Business deleted",
    };
  }
}

Object.freeze(BusinessDeleteApplication);
