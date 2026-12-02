package com.echotrace.tracker.data

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import javax.inject.Inject
import javax.inject.Singleton

@Singleton
class ServiceStateHolder @Inject constructor() {
    private val _state = MutableStateFlow(ServiceLiveState())
    val state: StateFlow<ServiceLiveState> = _state.asStateFlow()

    fun update(transform: (ServiceLiveState) -> ServiceLiveState) {
        _state.update(transform)
    }
}
