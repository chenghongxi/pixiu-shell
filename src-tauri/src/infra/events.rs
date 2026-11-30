use anyhow::Result;
use std::sync::Arc;

pub(crate) struct EventSink<T> {
    callback: Arc<dyn Fn(T) -> Result<()> + Send + Sync>,
}

impl<T> Clone for EventSink<T> {
    fn clone(&self) -> Self {
        Self {
            callback: Arc::clone(&self.callback),
        }
    }
}
impl<T> EventSink<T> {
    pub(crate) fn new(callback: impl Fn(T) -> Result<()> + Send + Sync + 'static) -> Self {
        Self {
            callback: Arc::new(callback),
        }
    }
    pub(crate) fn send(&self, event: T) -> Result<()> {
        (self.callback)(event)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    #[test]
    fn sends_typed_events_through_clones_and_propagates_failures() -> Result<()> {
        let output = Arc::new(Mutex::new(Vec::new()));
        let target = output.clone();
        let sink = EventSink::new(move |value: u32| {
            target.lock().unwrap().push(value);
            Ok(())
        });
        sink.send(1)?;
        sink.clone().send(2)?;
        assert_eq!(*output.lock().unwrap(), vec![1, 2]);
        let failing = EventSink::new(|_: ()| anyhow::bail!("closed"));
        assert_eq!(failing.send(()).unwrap_err().to_string(), "closed");
        Ok(())
    }
}
