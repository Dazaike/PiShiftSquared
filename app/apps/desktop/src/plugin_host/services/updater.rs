//! `Updater`: the app's own updates. PiShift has none: there is no state, a check is refused and
//! an install says why.

use std::rc::Rc;

use opencode_plugin_runtime::bindings::{Encoded, TypedCompleter, services::updater as binding};
use opencode_plugin_spec as spec;

use super::{HostCtx, JsResult, Val, lazy_signals, spec_half};
use crate::plugin_host::vm::Vmx;

const NO_UPDATER: &str = "This app has no updater";

struct UpdaterHost;

impl binding::Service for UpdaterHost {
    fn state(&self, _ctx: &mut HostCtx<'_>) -> JsResult<Encoded<Option<spec::UpdaterState>>> {
        Ok(None::<spec::UpdaterState>.into())
    }

    fn check_async(
        &self,
        _ctx: &mut HostCtx<'_>,
        done: TypedCompleter<spec::UpdaterState>,
    ) -> JsResult<()> {
        done.reject(NO_UPDATER);
        Ok(())
    }

    fn install_async(
        &self,
        _ctx: &mut HostCtx<'_>,
        done: TypedCompleter<Option<String>>,
    ) -> JsResult<()> {
        done.resolve(Some(NO_UPDATER.to_owned()));
        Ok(())
    }
}

pub fn build(ctx: &mut HostCtx<'_>, vmx: &Rc<Vmx>, obj: Val) -> JsResult<()> {
    binding::register(ctx, obj, spec_half(vmx.half.kind), Rc::new(UpdaterHost))?;
    lazy_signals(ctx, vmx, obj, binding::SERVICE, binding::SIGNALS)
}
